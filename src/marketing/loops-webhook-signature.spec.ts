import { createHmac } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { marketingWebhookConfig } from './marketing-config';
import { verifyLoopsWebhook } from './loops-webhook-signature';

const key = Buffer.alloc(32, 7);
const time = 1_765_000_000;
const id = 'synthetic-event';
const raw = Buffer.from('{"eventName":"testing.testEvent"}');

function sign(body: Buffer, timestamp = time, signingKey = key) {
  const signature = createHmac('sha256', signingKey)
    .update(`${id}.${timestamp}.`)
    .update(body)
    .digest('base64');
  return {
    'webhook-id': id,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': `v1,${signature}`,
  };
}

describe('Loops signature verification', () => {
  it('authenticates exact raw bytes with multiple v1 signatures', () => {
    const headers = sign(raw);
    headers['webhook-signature'] =
      `v1,${Buffer.alloc(32).toString('base64')} ${headers['webhook-signature']}`;
    expect(verifyLoopsWebhook(headers, raw, key, time)).toEqual({
      id,
      payload: { eventName: 'testing.testEvent' },
    });
  });
  it('rejects tampering and signed request outside timestamp tolerance', () => {
    expect(() =>
      verifyLoopsWebhook(
        sign(raw),
        Buffer.from(' { "eventName":"testing.testEvent"}'),
        key,
        time,
      ),
    ).toThrow('Invalid webhook signature');
    expect(() =>
      verifyLoopsWebhook(sign(raw, time - 301), raw, key, time),
    ).toThrow('Invalid webhook signature');
    expect(() =>
      verifyLoopsWebhook(sign(raw, time + 301), raw, key, time),
    ).toThrow('Invalid webhook signature');
    expect(() =>
      verifyLoopsWebhook(sign(raw, time, Buffer.alloc(32, 1)), raw, key, time),
    ).toThrow('Invalid webhook signature');
  });
  it('rejects missing, duplicate header, malformed and oversized bodies', () => {
    expect(() => verifyLoopsWebhook({}, raw, key, time)).toThrow(
      'Invalid webhook signature',
    );
    expect(() =>
      verifyLoopsWebhook(
        { ...sign(raw), 'webhook-id': ['a', 'b'] },
        raw,
        key,
        time,
      ),
    ).toThrow('Invalid webhook signature');
    expect(() => verifyLoopsWebhook(sign(raw), undefined, key, time)).toThrow(
      'Invalid webhook body',
    );
    const badJson = Buffer.from('not a JSON object');
    expect(() => verifyLoopsWebhook(sign(badJson), badJson, key, time)).toThrow(
      'Invalid webhook body',
    );
    const oversized = Buffer.alloc(32769);
    expect(() =>
      verifyLoopsWebhook(sign(oversized), oversized, key, time),
    ).toThrow('Invalid webhook body');
  });
});

describe('Loops inbound revocation configuration', () => {
  const configuration = {
    LOOPS_MARKETING_WEBHOOK_ENABLED: 'true',
    LOOPS_MARKETING_ENABLED: 'false',
    LOOPS_MARKETING_SYNC_ENABLED: 'false',
    LOOPS_MARKETING_ENVIRONMENT: 'local',
    SENTRY_ENVIRONMENT: 'local',
    LOOPS_PRODUCT_UPDATES_LIST_ID: 'fake-product',
    LOOPS_TRADING_TIPS_LIST_ID: 'fake-tips',
    LOOPS_SIGNING_SECRET: `whsec_${key.toString('base64')}`,
  };
  it('can receive revocations independently from outbound config and credentials', () => {
    expect(marketingWebhookConfig(new ConfigService(configuration))).toEqual({
      environment: 'local',
      productList: 'fake-product',
      tipsList: 'fake-tips',
      key,
    });
  });
  it.each([
    { LOOPS_MARKETING_WEBHOOK_ENABLED: 'false' },
    { SENTRY_ENVIRONMENT: 'production' },
    { LOOPS_SIGNING_SECRET: '' },
    { LOOPS_SIGNING_SECRET: 'invalid-secret' },
    { LOOPS_SIGNING_SECRET: 'whsec_YQ==' },
    { LOOPS_TRADING_TIPS_LIST_ID: 'fake-product' },
  ])('fails closed on ambiguous configuration %j', (override) => {
    expect(
      marketingWebhookConfig(
        new ConfigService({ ...configuration, ...override }),
      ),
    ).toBeNull();
  });
});
