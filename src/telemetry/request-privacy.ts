import type { Event } from '@sentry/nestjs';

/**
 * Skip HTTP breadcrumbs/spans for requests whose URL carries a market-data
 * credential. Error handling alone cannot scrub auto-instrumented requests.
 */
export function hasProviderKeyInUrl(url: string): boolean {
  const query = url.indexOf('?');
  if (query === -1) return false;
  const fragment = url.indexOf('#', query + 1);
  const params = new URLSearchParams(
    url.slice(query + 1, fragment === -1 ? undefined : fragment),
  );
  for (const name of params.keys()) {
    if (name.toLowerCase().replace(/[_-]/g, '') === 'apikey') return true;
  }
  return false;
}

const TRADE_DATE_RANGE_ROUTES = new Set([
  '/trade/range',
  '/trade/symbol/range',
  '/trade/search',
  '/journal/search',
  // SCRUM-101: the query is the emailed Excel export link's bearer token.
  '/export/v1/download',
]);

export function isTradeDateRangeUrl(url: string): boolean {
  try {
    const { pathname } = new URL(url, 'http://localhost');
    return TRADE_DATE_RANGE_ROUTES.has(pathname.replace(/\/$/, ''));
  } catch {
    return false;
  }
}

/** Auth routes whose bodies carry email addresses, passwords, or one-time tokens. */
export function isSensitiveAuthRequestUrl(url: string): boolean {
  try {
    const path = decodeURIComponent(new URL(url, 'http://localhost').pathname);
    return (
      /^\/auth\/(?:email-change|email-verification|account-recovery)(?:\/|$)/.test(
        path,
      ) || /^\/import\/v1\/web-session(?:\/|$)/.test(path)
    );
  } catch {
    return false;
  }
}

/**
 * MT4 import API (SCRUM-94/103): bodies are broker reports, review choices or
 * web-uploader credentials, and requests may carry the uploader's session
 * cookie and CSRF token.
 */
export function isImportRequestUrl(url: string): boolean {
  try {
    const path = decodeURIComponent(new URL(url, 'http://localhost').pathname);
    return /^\/import\/v1(?:\/|$)/.test(path);
  } catch {
    return false;
  }
}

const IMPORT_SENSITIVE_HEADERS = new Set([
  'cookie',
  'x-csrf-token',
  'idempotency-key',
]);

/** Keep diagnostic context, but omit app credentials and private trade filters. */
export function redactSensitiveRequestData<T extends Event>(event: T): T {
  const { request } = event;
  if (!request) return event;

  // Sentry recognizes standard Authorization headers, but Zenlot's auth
  // guard uses the custom accessToken header. Match every casing.
  const url = request.url;
  const privateMarketing = !!url && isMarketingPreferenceUrl(url);
  const importRequest = !!url && isImportRequestUrl(url);
  const sensitiveHeader = (name: string) => {
    const normalized = name.toLowerCase();
    return (
      normalized === 'accesstoken' ||
      (privateMarketing && normalized.startsWith('webhook-')) ||
      (importRequest && IMPORT_SENSITIVE_HEADERS.has(normalized))
    );
  };
  let headers = request.headers;
  if (headers && Object.keys(headers).some(sensitiveHeader)) {
    headers = Object.fromEntries(
      Object.entries(headers).filter(([name]) => !sensitiveHeader(name)),
    );
  }
  if (url && isTradeDateRangeUrl(url)) {
    const redactedRequest = { ...request, url: url.split(/[?#]/, 1)[0] };
    delete redactedRequest.query_string;
    if (headers !== request.headers) redactedRequest.headers = headers;

    // Fastify can use the raw URL as a fallback trace name, even when
    // inbound tracing is suppressed. Sentry serializes this metadata in
    // the envelope header, separately from the already-redacted request.
    const redactedEvent = { ...event, request: redactedRequest };
    if (event.transaction) {
      redactedEvent.transaction = event.transaction.split(/[?#]/, 1)[0];
    }
    const trace = event.sdkProcessingMetadata?.dynamicSamplingContext;
    if (trace?.transaction) {
      redactedEvent.sdkProcessingMetadata = {
        ...event.sdkProcessingMetadata,
        dynamicSamplingContext: {
          ...trace,
          transaction: trace.transaction.split(/[?#]/, 1)[0],
        },
      };
    }
    return redactedEvent;
  }

  const redactBody =
    url &&
    (isSensitiveAuthRequestUrl(url) ||
      importRequest ||
      isAttachmentRequestUrl(url) ||
      isJournalTagWriteUrl(url) ||
      isMarketingPreferenceUrl(url)) &&
    'data' in request;
  const redactCookies = importRequest && 'cookies' in request;
  if (headers === request.headers && !redactBody && !redactCookies)
    return event;
  const redactedRequest = { ...request };
  if (headers !== request.headers) redactedRequest.headers = headers;
  if (redactBody) delete redactedRequest.data;
  if (redactCookies) delete redactedRequest.cookies;
  return { ...event, request: redactedRequest };
}

/** Attachment filenames and bearer URLs never belong in telemetry. */
export function isAttachmentRequestUrl(url: string): boolean {
  try {
    const path = decodeURIComponent(new URL(url, 'http://localhost').pathname);
    return /^\/attachments(?:\/|$)/.test(path);
  } catch {
    return false;
  }
}

export function isPrivateAttachmentStorageUrl(url: string): boolean {
  try {
    const parsed = new URL(url, 'http://localhost');
    if (
      /\/users\/[^/]+\/attachments\//.test(decodeURIComponent(parsed.pathname))
    )
      return true;
    return [...parsed.searchParams.keys()].some(
      (key) => key.toLowerCase() === 'x-amz-signature',
    );
  } catch {
    return false;
  }
}

/** Journal and trade note requests may carry private tag values. */
export function isJournalTagWriteUrl(url: string): boolean {
  try {
    const path = decodeURIComponent(new URL(url, 'http://localhost').pathname);
    return /^\/(?:journal(?:\/[^/]+)?|trade(?:\/[^/]+(?:\/(?:tags|reflection))?)?|risk\/trades)\/?$/.test(
      path,
    );
  } catch {
    return false;
  }
}

/** Never trace Loops contact URLs (which may contain email or user ID). */
export function isPrivateMarketingProviderUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      ['app.loops.so', 'zenlot-loops-mock'].includes(parsed.hostname) &&
      parsed.pathname.startsWith('/api/v1/contacts/')
    );
  } catch {
    return false;
  }
}

/** Never trace Mixpanel deletion requests, whose IDs lead to a deleted account. */
export function isAnalyticsDeletionUrl(url: string): boolean {
  try {
    const { hostname, pathname } = new URL(url);
    return (
      hostname === 'mixpanel.com' &&
      pathname.startsWith('/api/app/data-deletions/')
    );
  } catch {
    return false;
  }
}

export function isMarketingPreferenceUrl(url: string): boolean {
  try {
    return [
      '/marketing/preferences',
      '/marketing/preferences/resubscribe-requests',
      '/marketing/webhooks/loops',
    ].includes(new URL(url, 'http://localhost').pathname.replace(/\/$/, ''));
  } catch {
    return false;
  }
}
