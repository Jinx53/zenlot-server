import { ConfigService } from '@nestjs/config';
import {
  requestUserAllowed,
  resubscribeConfig,
} from './marketing-resubscribe-config';

const admin = '11111111-1111-4111-8111-111111111111';
const user = '22222222-2222-4222-8222-222222222222';
const staging = {
  LOOPS_MARKETING_RESUBSCRIBE_REQUESTS_ENABLED: 'true',
  LOOPS_MARKETING_ENVIRONMENT: 'staging',
  SENTRY_ENVIRONMENT: 'staging',
  LOOPS_MARKETING_REQUEST_ADMIN_IDS: admin,
  LOOPS_MARKETING_TEST_USER_IDS: user,
  EMAIL_PROVIDER: 'nodemailer',
  EMAIL_FROM: 'test@qa.test',
  LOOPS_MARKETING_REQUEST_SUPPORT_EMAIL: 'support@qa.test',
  SMTP_HOST: 'mailpit',
};

describe('marketing review support configuration', () => {
  it('allows only explicitly configured staging synthetic users and local sink', () => {
    const config = resubscribeConfig(new ConfigService(staging));
    expect(config).toMatchObject({
      environment: 'staging',
      recipient: 'support@qa.test',
      adminIds: [admin],
      testUserIds: [user],
    });
    expect(requestUserAllowed(config, user)).toBe(true);
    expect(requestUserAllowed(config, admin)).toBe(false);
  });
  it.each([
    { LOOPS_MARKETING_RESUBSCRIBE_REQUESTS_ENABLED: 'false' },
    { SENTRY_ENVIRONMENT: 'production' },
    { LOOPS_MARKETING_TEST_USER_IDS: '' },
    { LOOPS_MARKETING_REQUEST_ADMIN_IDS: 'invalid' },
    { LOOPS_MARKETING_REQUEST_SUPPORT_EMAIL: 'support@zenlot.net' },
    {
      LOOPS_MARKETING_REQUEST_SUPPORT_EMAIL:
        'test@qa.test,other@example.invalid',
    },
    { SMTP_HOST: 'email-smtp.us-east-1.amazonaws.com' },
    { SMTP_HOST: 'smtp.hostinger.com' },
    { SMTP_HOST: 'smtp.custom-mail-provider.net' },
    { EMAIL_PROVIDER: 'sendgrid' },
  ])('fails closed on unsafe staging settings %j', (override) => {
    expect(
      resubscribeConfig(new ConfigService({ ...staging, ...override })),
    ).toBeNull();
  });
  it('production accepts the configured SMTP provider and approved support mailbox', () => {
    const prod = {
      ...staging,
      LOOPS_MARKETING_ENVIRONMENT: 'production',
      SENTRY_ENVIRONMENT: 'production',
      SUPPORT_EMAIL: 'support@zenlot.net',
      SMTP_HOST: 'email-smtp.us-east-1.amazonaws.com',
    };
    expect(resubscribeConfig(new ConfigService(prod))).toMatchObject({
      environment: 'production',
      recipient: 'support@zenlot.net',
    });
    expect(
      resubscribeConfig(
        new ConfigService({ ...prod, SUPPORT_EMAIL: 'wrong@zenlot.net' }),
      ),
    ).toBeNull();
    expect(
      resubscribeConfig(new ConfigService({ ...prod, SMTP_HOST: 'mailpit' })),
    ).toBeNull();
    for (const address of [
      'support@zenlot.net',
      "'Zenlot Support' <support@zenlot.net>",
      '"Zenlot Support" <support@zenlot.net>',
      'Zenlot Support <support@zenlot.net>',
    ]) {
      expect(
        resubscribeConfig(
          new ConfigService({
            ...prod,
            SUPPORT_EMAIL: address,
            SMTP_HOST: 'smtp.hostinger.com',
          }),
        ),
      ).toMatchObject({ recipient: 'support@zenlot.net' });
    }
    expect(
      resubscribeConfig(
        new ConfigService({
          ...prod,
          SMTP_HOST: 'smtp.custom-mail-provider.net',
        }),
      ),
    ).toMatchObject({ recipient: 'support@zenlot.net' });
    for (const override of [
      { SUPPORT_EMAIL: 'support@zenlot.net,other@zenlot.net' },
      { SUPPORT_EMAIL: 'Zenlot Support <wrong@zenlot.net>' },
      {
        SUPPORT_EMAIL: '"Zenlot Support" <support@zenlot.net>,other@zenlot.net',
      },
      { SMTP_HOST: 'smtp.hostinger.com.example.invalid' },
      { SMTP_HOST: 'localhost' },
      { SMTP_HOST: '127.0.0.2' },
      { SMTP_HOST: 'mailhog' },
      { SMTP_HOST: 'smtp.testing.test' },
      { SMTP_HOST: 'https://smtp.example.net' },
      { SMTP_HOST: 'smtp..example.net' },
      { SMTP_HOST: '' },
      { EMAIL_PROVIDER: 'sendgrid' },
    ]) {
      expect(
        resubscribeConfig(
          new ConfigService({
            ...prod,
            SMTP_HOST: 'smtp.hostinger.com',
            ...override,
          }),
        ),
      ).toBeNull();
    }
  });
});

it('dedicated staging SMTP sink leaves ordinary SMTP configuration unchanged and rejects production', () => {
  const test = {
    ...staging,
    LOOPS_MARKETING_TEST_MODE: 'true',
    LOOPS_MARKETING_REQUEST_SUPPORT_EMAIL: 'support@marketing.test',
    SMTP_HOST: 'email-smtp.us-east-1.amazonaws.com',
  };
  expect(resubscribeConfig(new ConfigService(test))).toMatchObject({
    testSink: true,
    recipient: 'support@marketing.test',
  });
  expect(
    resubscribeConfig(
      new ConfigService({
        ...test,
        LOOPS_MARKETING_REQUEST_SUPPORT_EMAIL: 'support@zenlot.net',
      }),
    ),
  ).toBeNull();
  expect(
    resubscribeConfig(
      new ConfigService({
        ...test,
        LOOPS_MARKETING_ENVIRONMENT: 'production',
        SENTRY_ENVIRONMENT: 'production',
        SUPPORT_EMAIL: 'support@zenlot.net',
      }),
    ),
  ).toBeNull();
});
