import { ConfigService } from '@nestjs/config';
import { isUUID } from 'class-validator';

export interface MarketingConfig {
  apiKey: string;
  productList: string;
  tipsList: string;
  environment: string;
  testUserIds: string[];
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
    !/^[a-zA-Z0-9_-]{1,100}$/.test(productList) ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(tipsList) ||
    productList === tipsList ||
    (environment === 'staging' &&
      (!testUserIds.length || !testUserIds.every((id) => isUUID(id))))
  )
    return null;
  return { apiKey, productList, tipsList, environment, testUserIds };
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
}

export function marketingWebhookConfig(
  config: ConfigService,
): MarketingWebhookConfig | null {
  if (config.get<string>('LOOPS_MARKETING_WEBHOOK_ENABLED') !== 'true')
    return null;
  const environment = config.get<string>('LOOPS_MARKETING_ENVIRONMENT') ?? '';
  const productList = config.get<string>('LOOPS_PRODUCT_UPDATES_LIST_ID') ?? '';
  const tipsList = config.get<string>('LOOPS_TRADING_TIPS_LIST_ID') ?? '';
  const secret = config.get<string>('LOOPS_SIGNING_SECRET')?.trim() ?? '';
  const encoded = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  if (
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
  return { environment, productList, tipsList, key };
}
