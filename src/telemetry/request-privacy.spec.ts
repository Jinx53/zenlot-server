import type { ErrorEvent, init } from '@sentry/nestjs';
import {
  hasProviderKeyInUrl,
  isTradeDateRangeUrl,
  isJournalTagWriteUrl,
  isSensitiveAuthRequestUrl,
  isAttachmentRequestUrl,
  isPrivateAttachmentStorageUrl,
  isPrivateMarketingProviderUrl,
  isAnalyticsDeletionUrl,
  isMarketingPreferenceUrl,
  isImportRequestUrl,
  redactSensitiveRequestData,
} from './request-privacy';

type SentryOptions = NonNullable<Parameters<typeof init>[0]>;
type TransactionEvent = Parameters<
  NonNullable<SentryOptions['beforeSendTransaction']>
>[0];

describe('Sentry outbound provider URL filter', () => {
  it.each(['apikey', 'api_key', 'API-Key', 'api%5Fkey'])(
    'suppresses telemetry for the %s credential parameter',
    (key) => {
      expect(
        hasProviderKeyInUrl(
          `https://example.invalid/quote?symbol=EURUSD&${key}=fake-key`,
        ),
      ).toBe(true);
    },
  );

  it('does not suppress unrelated query parameters or paths', () => {
    expect(hasProviderKeyInUrl('https://example.invalid/apikey')).toBe(false);
    expect(
      hasProviderKeyInUrl(
        'https://example.invalid/quote?symbol=EURUSD&apikeyHint=foo',
      ),
    ).toBe(false);
  });
});

describe('Sentry trade-history request privacy', () => {
  it.each(['/trade/range', '/trade/symbol/range', '/trade/symbol/range/'])(
    'preserves error context but strips filters from %s',
    (route) => {
      const url = `https://api.example.invalid${route}`;
      const query = 'userId=fake-user-id&symbol=EURUSD';
      expect(isTradeDateRangeUrl(route)).toBe(true);
      expect(
        redactSensitiveRequestData({
          message: 'Trade history failed',
          request: { url: `${url}?${query}`, query_string: query },
        }),
      ).toEqual({
        message: 'Trade history failed',
        request: { url },
      });
    },
  );

  it('strips trade filters from event and envelope trace names without losing trace IDs', () => {
    const route = '/trade/range';
    const transaction = `GET ${route}?userId=fake-private-id`;
    const dynamicSamplingContext = {
      trace_id: 'test-trace',
      public_key: 'test-public-key',
      transaction,
    };
    const event: ErrorEvent = {
      type: undefined,
      transaction,
      request: {
        url: `https://api.example.invalid${route}?userId=fake-private-id`,
      },
      sdkProcessingMetadata: { dynamicSamplingContext },
    };

    const redacted = redactSensitiveRequestData(event);
    expect(redacted.transaction).toBe(`GET ${route}`);
    expect(redacted.sdkProcessingMetadata?.dynamicSamplingContext).toEqual({
      trace_id: 'test-trace',
      public_key: 'test-public-key',
      transaction: `GET ${route}`,
    });
    expect(
      event.sdkProcessingMetadata?.dynamicSamplingContext?.transaction,
    ).toBe(transaction);
  });

  it('leaves other transaction request context unchanged', () => {
    const event = {
      request: { url: 'https://api.example.invalid/health?check=true' },
    };
    expect(redactSensitiveRequestData(event)).toBe(event);
    expect(isTradeDateRangeUrl('/trade/range-preview')).toBe(false);
  });
});

describe('Excel export link privacy (SCRUM-101)', () => {
  it('drops the bearer token from the download link before it is recorded', () => {
    const url = 'https://api.example.invalid/export/v1/download';
    const query =
      'token=0f8fad5b-d9cb-469f-a165-70867728950e.1767000000000.mac';
    expect(isTradeDateRangeUrl(`/export/v1/download?${query}`)).toBe(true);
    expect(
      redactSensitiveRequestData({
        message: 'Download failed',
        request: { url: `${url}?${query}`, query_string: query },
      }),
    ).toEqual({ message: 'Download failed', request: { url } });
  });
});

describe('Sentry custom auth header privacy', () => {
  it.each(['accesstoken', 'AccessToken', 'ACCESSTOKEN', 'aCcEsStOkEn'])(
    'removes %s while retaining route and ordinary headers on error events',
    (header) => {
      const url =
        'https://api.example.invalid/trade/range?userId=fake-private-id';
      const original: ErrorEvent = {
        type: undefined,
        message: 'Trade history failed',
        request: {
          url,
          query_string: 'userId=fake-private-id',
          headers: { [header]: 'fake-token', accept: 'application/json' },
        },
      };
      const redacted: ErrorEvent = redactSensitiveRequestData(original);
      expect(redacted).toEqual({
        type: undefined,
        message: 'Trade history failed',
        request: {
          url: 'https://api.example.invalid/trade/range',
          headers: { accept: 'application/json' },
        },
      });
      expect(original.request?.headers?.[header]).toBe('fake-token');
      expect(original.request?.url).toBe(url);
    },
  );

  it('also protects transaction events without removing unrelated queries or lookalike headers', () => {
    const url = 'https://api.example.invalid/health?check=true';
    const original: TransactionEvent = {
      type: 'transaction',
      transaction: 'GET /health',
      request: {
        url,
        query_string: 'check=true',
        headers: { AccessTOKEN: 'fake-token', accessTokenHint: 'safe' },
      },
    };
    const redacted: TransactionEvent = redactSensitiveRequestData(original);
    expect(redacted).toEqual({
      type: 'transaction',
      transaction: 'GET /health',
      request: {
        url,
        query_string: 'check=true',
        headers: { accessTokenHint: 'safe' },
      },
    });
  });
});

describe('Sentry credential-bearing auth body privacy', () => {
  it.each([
    '/auth/email-change/request',
    '/auth/email-change/confirm',
    '/auth/email-verification/request',
    '/auth/email-verification/confirm',
    '/auth/account-recovery/request',
    '/auth/account-recovery/confirm',
    '/auth/%65mail-change/confirm/',
  ])('blocks capture and drops injected request data on %s', (route) => {
    const url = `https://api.example.invalid${route}`;
    const original: ErrorEvent = {
      type: undefined,
      message: 'Auth request failed',
      request: {
        url,
        method: 'POST',
        headers: { AccessToken: 'fake-access-token' },
        data: {
          password: 'fake-password',
          code: 'fake-code',
          email: 'test@example.invalid',
        },
      },
    };
    expect(isSensitiveAuthRequestUrl(route)).toBe(true);
    expect(redactSensitiveRequestData(original)).toEqual({
      type: undefined,
      message: 'Auth request failed',
      request: { url, method: 'POST', headers: {} },
    });
    expect(original.request?.data).toHaveProperty('password', 'fake-password');
  });

  it.each([
    '/auth/account-recovery-guide',
    '/auth/email-verification-hint',
    '/logs',
  ])('preserves unrelated request bodies on %s', (route) => {
    const event: TransactionEvent = {
      type: 'transaction',
      request: {
        url: `https://api.example.invalid${route}`,
        data: { check: 'safe' },
      },
    };
    expect(isSensitiveAuthRequestUrl(route)).toBe(false);
    expect(redactSensitiveRequestData(event)).toBe(event);
  });
});

describe('Attachment telemetry privacy', () => {
  it('strips private filename and user token from signed upload requests', () => {
    const url = 'https://api.example.invalid/attachments/upload-url';
    expect(isAttachmentRequestUrl(url)).toBe(true);
    expect(
      redactSensitiveRequestData({
        request: {
          url,
          data: { filename: 'private-statement.pdf' },
          headers: { accessToken: 'secret' },
        },
      }),
    ).toEqual({ request: { url, headers: {} } });
  });
  it('suppresses signed URLs and opaque storage keys', () => {
    expect(
      isPrivateAttachmentStorageUrl(
        'https://storage.example.invalid/bucket/users/id/attachments/opaque',
      ),
    ).toBe(true);
    expect(
      isPrivateAttachmentStorageUrl(
        'https://storage.example.invalid/file?X-Amz-Signature=secret',
      ),
    ).toBe(true);
    expect(
      isPrivateAttachmentStorageUrl(
        'https://storage.example.invalid/public/welcome.gif',
      ),
    ).toBe(false);
  });
});

describe('structured tag telemetry', () => {
  it.each([
    '/trade/search?tagAliases=emotion%3Acalm',
    '/journal/search?query=PrivateEmotion',
  ])('strips private search values from traces and request %s', (url) => {
    expect(isTradeDateRangeUrl(url)).toBe(true);
    const redacted = redactSensitiveRequestData({
      request: { url, query_string: 'PrivateEmotion' },
      transaction: 'GET ' + url,
    });
    expect(JSON.stringify(redacted)).not.toContain('PrivateEmotion');
    expect(JSON.stringify(redacted)).not.toContain('emotion%3Acalm');
  });
  it.each([
    '/journal',
    '/journal/synthetic',
    '/trade/synthetic/tags',
    '/trade/synthetic/reflection',
    '/trade/synthetic',
    '/risk/trades',
  ])('never captures a body with private journal tags on %s', (url) => {
    expect(isJournalTagWriteUrl(url)).toBe(true);
    const redacted = redactSensitiveRequestData({
      request: {
        url,
        data: { tags: ['PrivateEmotion'], plainText: 'private note' },
      },
    });
    expect(redacted.request?.data).toBeUndefined();
  });
});

describe('Mixpanel deletion telemetry privacy', () => {
  it('suppresses deletion requests but not other Mixpanel calls', () => {
    const base = 'https://mixpanel.com/api/app/';
    expect(
      isAnalyticsDeletionUrl(
        `${base}data-deletions/v3.0/task-1?token=synthetic`,
      ),
    ).toBe(true);
    expect(isAnalyticsDeletionUrl(`${base}me`)).toBe(false);
    expect(isAnalyticsDeletionUrl('not a url')).toBe(false);
  });
});

describe('marketing consent telemetry privacy', () => {
  it('suppresses provider contact URLs but not unrelated HTTP calls', () => {
    expect(
      isPrivateMarketingProviderUrl(
        'https://app.loops.so/api/v1/contacts/find?email=synthetic%40example.invalid',
      ),
    ).toBe(true);
    expect(
      isPrivateMarketingProviderUrl(
        'https://app.loops.so/api/v1/contacts/create',
      ),
    ).toBe(true);
    expect(
      isPrivateMarketingProviderUrl(
        'https://example.invalid/api/v1/contacts/find',
      ),
    ).toBe(false);
  });

  it('strips consent choices from logged request body', () => {
    const url = 'https://api.example.invalid/marketing/preferences';
    expect(isMarketingPreferenceUrl(url)).toBe(true);
    expect(
      isMarketingPreferenceUrl(
        'https://api.example.invalid/marketing/webhooks/loops',
      ),
    ).toBe(true);
    expect(
      redactSensitiveRequestData({
        request: {
          url: '/marketing/webhooks/loops',
          data: { contactIdentity: { email: 'synthetic@example.invalid' } },
          headers: {
            'Webhook-Signature': 'synthetic-signature',
            'webhook-id': 'synthetic-id',
            accept: 'application/json',
          },
        },
      }),
    ).toEqual({
      request: {
        url: '/marketing/webhooks/loops',
        headers: { accept: 'application/json' },
      },
    });
    expect(
      redactSensitiveRequestData({
        request: {
          url,
          data: { tradingTips: true },
          headers: { accessToken: 'fake' },
        },
      }),
    ).toEqual({ request: { url, headers: {} } });
  });
});

describe('MT4 import telemetry privacy (SCRUM-103)', () => {
  it.each([
    '/import/v1/web-session/signin',
    '/import/v1/web-session/exchange',
    '/import/v1/web-session/signout',
  ])('drops credentials, cookies and CSRF tokens on %s', (route) => {
    const url = `https://api.example.invalid${route}`;
    const original: ErrorEvent = {
      type: undefined,
      request: {
        url,
        method: 'POST',
        headers: {
          Cookie: 'zl_import=fake-session',
          'X-CSRF-Token': 'fake-csrf',
          Origin: 'https://zenlot.example.invalid',
        },
        cookies: { zl_import: 'fake-session' },
        data: {
          email: 'test@example.invalid',
          password: 'fake-password',
          code: 'fake-code',
        },
      },
    };
    expect(isSensitiveAuthRequestUrl(route)).toBe(true);
    const redacted = redactSensitiveRequestData(original);
    expect(redacted).toEqual({
      type: undefined,
      request: {
        url,
        method: 'POST',
        headers: { Origin: 'https://zenlot.example.invalid' },
      },
    });
    expect(JSON.stringify(redacted)).not.toMatch(
      /fake-(session|csrf|password|code)/,
    );
    expect(original.request?.cookies).toEqual({ zl_import: 'fake-session' });
  });

  it.each(['/import/v1/sessions', '/import/v1/sessions/abc/review'])(
    'drops the report, session cookie, CSRF and idempotency key on %s',
    (route) => {
      const event: TransactionEvent = {
        type: 'transaction',
        request: {
          url: `https://api.example.invalid${route}`,
          headers: {
            cookie: 'zl_import=fake-session',
            'x-csrf-token': 'fake-csrf',
            'idempotency-key': 'fake-key',
            'user-agent': 'jest',
          },
          cookies: { zl_import: 'fake-session' },
          data: '<html>broker report</html>',
        },
      };
      expect(redactSensitiveRequestData(event).request).toEqual({
        url: `https://api.example.invalid${route}`,
        headers: { 'user-agent': 'jest' },
      });
    },
  );

  it('leaves cookies and the idempotency key on other routes', () => {
    const event: TransactionEvent = {
      type: 'transaction',
      request: {
        url: 'https://api.example.invalid/importers',
        headers: { cookie: 'a=b', 'idempotency-key': 'k' },
        cookies: { a: 'b' },
      },
    };
    expect(isImportRequestUrl('/importers')).toBe(false);
    expect(isImportRequestUrl('/import/v1')).toBe(true);
    expect(redactSensitiveRequestData(event)).toBe(event);
  });
});
