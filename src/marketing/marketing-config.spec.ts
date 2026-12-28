import { ConfigService } from '@nestjs/config';
import { marketingConfig } from './marketing-config';

describe('Loops marketing config', () => {
  const complete = {
    LOOPS_MARKETING_ENABLED: 'true',
    LOOPS_MARKETING_SYNC_ENABLED: 'true',
    LOOPS_MARKETING_ENVIRONMENT: 'staging',
    SENTRY_ENVIRONMENT: 'staging',
    LOOPS_API_KEY: 'fake',
    LOOPS_MARKETING_TEST_USER_IDS: '11111111-1111-4111-8111-111111111111',
    LOOPS_PRODUCT_UPDATES_LIST_ID: 'fake-product',
    LOOPS_TRADING_TIPS_LIST_ID: 'fake-tips',
  };
  it('fails closed on default and partial config', () => {
    expect(marketingConfig(new ConfigService({}))).toBeNull();
    for (const key of Object.keys(complete)) {
      expect(
        marketingConfig(new ConfigService({ ...complete, [key]: '' })),
      ).toBeNull();
    }
  });
  it('rejects cross-environment or duplicate list config', () => {
    expect(
      marketingConfig(
        new ConfigService({ ...complete, SENTRY_ENVIRONMENT: 'production' }),
      ),
    ).toBeNull();
    expect(
      marketingConfig(
        new ConfigService({
          ...complete,
          LOOPS_TRADING_TIPS_LIST_ID: 'fake-product',
        }),
      ),
    ).toBeNull();
  });
  it('accepts complete explicit config', () => {
    expect(marketingConfig(new ConfigService(complete))).toEqual({
      apiKey: 'fake',
      productList: 'fake-product',
      tipsList: 'fake-tips',
      environment: 'staging',
      testUserIds: ['11111111-1111-4111-8111-111111111111'],
    });
  });
});
