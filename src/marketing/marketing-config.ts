import { ConfigService } from '@nestjs/config';
import { isUUID } from 'class-validator';

export interface MarketingConfig {
  apiKey: string;
  productList: string;
  tipsList: string;
  environment: string;
  testUserIds: string[];
  /** Staging-only, hardcoded isolated mock hostname; never set in production. */
  testMode?: true;
}

// Separate Loops accounts/keys and lists per environment. The explicit second
// switch is a release gate: consent capture alone must not export contacts.
export function marketingConfig(config: ConfigService): MarketingConfig | null {
  if (
    config.get<string>('LOOPS_MARKETING_ENABLED') !== 'true' ||
    config.get<string>('LOOPS_MARKETING_SYNC_ENABLED') !== 'true'
  )
    return null;
  const environment = config.get<string>('LOOPS_MARKETING_ENVIRONMENT') ?? '';
  const testMode = config.get<string>('LOOPS_MARKETING_TEST_MODE') === 'true';
  const apiKey = config.get<string>('LOOPS_API_KEY')?.trim() ?? '';
  const productList = config.get<string>('LOOPS_PRODUCT_UPDATES_LIST_ID') ?? '';
  const tipsList = config.get<string>('LOOPS_TRADING_TIPS_LIST_ID') ?? '';
  const testUserIds = (
    config.get<string>('LOOPS_MARKETING_TEST_USER_IDS') ?? ''
  )
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (
    !['local', 'staging', 'production'].includes(environment) ||
    environment !== config.get<string>('SENTRY_ENVIRONMENT') ||
    !apiKey ||
    (!testMode &&
      (apiKey === 'synthetic-test-only' ||
        productList === 'staging-test-product' ||
        tipsList === 'staging-test-tips')) ||
    (testMode &&
      (environment !== 'staging' ||
        apiKey !== 'synthetic-test-only' ||
        productList !== 'staging-test-product' ||
        tipsList !== 'staging-test-tips')) ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(productList) ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(tipsList) ||
    productList === tipsList ||
    (environment === 'staging' &&
      (!testUserIds.length || !testUserIds.every((id) => isUUID(id))))
  )
    return null;
  return {
    apiKey,
    productList,
    tipsList,
    environment,
    testUserIds,
    ...(testMode ? { testMode: true as const } : {}),
  };
}

export function canGrantMarketing(
  config: MarketingConfig | null,
  userId: string,
): boolean {
  return (
    !!config &&
    (config.environment !== 'staging' || config.testUserIds.includes(userId))
  );
}

// Inbound revocations must remain possible even if exporting new contacts is
// disabled. A separate key/environment/list config gates the signed endpoint.
export interface MarketingWebhookConfig {
  environment: string;
  productList: string;
  tipsList: string;
  key: Buffer;
  testUserIds?: string[];
}

export function marketingWebhookConfig(
  config: ConfigService,
): MarketingWebhookConfig | null {
  if (config.get<string>('LOOPS_MARKETING_WEBHOOK_ENABLED') !== 'true')
    return null;
  const environment = config.get<string>('LOOPS_MARKETING_ENVIRONMENT') ?? '';
  const productList = config.get<string>('LOOPS_PRODUCT_UPDATES_LIST_ID') ?? '';
  const testMode = config.get<string>('LOOPS_MARKETING_TEST_MODE') === 'true';
  const testUserIds = (
    config.get<string>('LOOPS_MARKETING_TEST_USER_IDS') ?? ''
  )
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  const tipsList = config.get<string>('LOOPS_TRADING_TIPS_LIST_ID') ?? '';
  const secret = config.get<string>('LOOPS_SIGNING_SECRET')?.trim() ?? '';
  const encoded = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  if (
    (testMode &&
      (environment !== 'staging' ||
        !testUserIds.length ||
        !testUserIds.every((id) => isUUID(id)) ||
        productList !== 'staging-test-product' ||
        tipsList !== 'staging-test-tips')) ||
    !['local', 'staging', 'production'].includes(environment) ||
    environment !== config.get<string>('SENTRY_ENVIRONMENT') ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(productList) ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(tipsList) ||
    productList === tipsList ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) ||
    encoded.length > 256
  )
    return null;
  const key = Buffer.from(encoded, 'base64');
  if (key.length < 16) return null;
  return {
    environment,
    productList,
    tipsList,
    key,
    ...(testMode ? { testUserIds } : {}),
  };
}
