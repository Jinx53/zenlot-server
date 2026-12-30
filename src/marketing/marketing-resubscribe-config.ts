import { ConfigService } from '@nestjs/config';
import { isUUID } from 'class-validator';
import { isIP } from 'node:net';

export interface ResubscribeConfig {
  environment: string;
  recipient: string;
  adminIds: string[];
  testUserIds: string[];
  testSink?: true;
}

const ids = (value?: string) =>
  (value ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);

export function resubscribeConfig(
  config: ConfigService,
): ResubscribeConfig | null {
  if (
    config.get<string>('LOOPS_MARKETING_RESUBSCRIBE_REQUESTS_ENABLED') !==
    'true'
  )
    return null;
  const environment = config.get<string>('LOOPS_MARKETING_ENVIRONMENT') ?? '';
  const testMode = config.get<string>('LOOPS_MARKETING_TEST_MODE') === 'true';
  const adminIds = ids(config.get<string>('LOOPS_MARKETING_REQUEST_ADMIN_IDS'));
  const testUserIds = ids(config.get<string>('LOOPS_MARKETING_TEST_USER_IDS'));
  const primary = (
    config.get<string>('EMAIL_PROVIDER') || 'nodemailer'
  ).toLowerCase();
  const smtpHost = config.get<string>('SMTP_HOST')?.trim().toLowerCase() ?? '';
  const configuredRecipient =
    (environment === 'production'
      ? config.get<string>('SUPPORT_EMAIL')
      : config.get<string>('LOOPS_MARKETING_REQUEST_SUPPORT_EMAIL')
    )
      ?.trim()
      .toLowerCase() ?? '';
  // SUPPORT_EMAIL may include Zenlot's approved display name. Pass only the
  // canonical mailbox to SMTP; do not accept arbitrary address lists.
  const recipient =
    environment === 'production' &&
    /^(?:'zenlot support'|"zenlot support"|zenlot support) <support@zenlot\.net>$/.test(
      configuredRecipient,
    )
      ? 'support@zenlot.net'
      : configuredRecipient;
  // The configured primary SMTP transport is the source of truth. Require a
  // well-formed DNS hostname in production, not a local or test sink, without
  // coupling the feature to a specific email provider.
  const productionSmtpConfigured =
    smtpHost.length <= 253 &&
    !isIP(smtpHost) &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(
      smtpHost,
    ) &&
    !/\.(?:test|invalid|localhost|example|local)$/.test(smtpHost);
  if (
    !['local', 'staging', 'production'].includes(environment) ||
    environment !== config.get<string>('SENTRY_ENVIRONMENT') ||
    (testMode &&
      (environment !== 'staging' || recipient !== 'support@marketing.test')) ||
    !adminIds.length ||
    !adminIds.every((id) => isUUID(id)) ||
    (environment === 'staging' &&
      (!testUserIds.length || !testUserIds.every((id) => isUUID(id)))) ||
    primary !== 'nodemailer' ||
    !config.get<string>('EMAIL_FROM') ||
    (environment === 'production'
      ? recipient !== 'support@zenlot.net' || !productionSmtpConfigured
      : // Non-production must use a designated local SMTP sink, never live SMTP or the
        // production support inbox. Local mock tests use the same config boundary.
        !/^[a-z0-9._+-]+@[a-z0-9.-]+\.(?:test|invalid)$/.test(recipient) ||
        (!testMode &&
          !['mailpit', 'mailhog', 'localhost', '127.0.0.1'].includes(smtpHost)))
  )
    return null;
  return {
    environment,
    recipient,
    adminIds,
    testUserIds,
    ...(testMode ? { testSink: true as const } : {}),
  };
}

export function requestUserAllowed(
  config: ResubscribeConfig | null,
  userId: string,
): boolean {
  return (
    !!config &&
    (config.environment !== 'staging' || config.testUserIds.includes(userId))
  );
}
