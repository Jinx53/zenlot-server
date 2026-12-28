import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { EmailModule } from './email.module';
import { EmailService } from './email.service';
import { EmailMessage } from './interfaces/email-transport.interface';
import { NodemailerEmailTransport } from './providers/nodemailer-email.transport';
import { SendGridEmailTransport } from './providers/sendgrid-email.transport';

describe('internal marketing request email transport policy', () => {
  it('never attempts a fallback after an ambiguous support alert, preserving normal fallback', async () => {
    const primary = {
      send: jest
        .fn<Promise<void>, [EmailMessage]>()
        .mockRejectedValue(new Error('synthetic timeout')),
    };
    const fallback = { send: jest.fn().mockResolvedValue(undefined) };
    const config = new ConfigService({
      EMAIL_PROVIDER: 'nodemailer',
      EMAIL_FROM: 'test@qa.test',
      SMTP_USER: 'fake-test-user',
      SMTP_PASSWORD: 'fake-test-password',
      FEEDBACK_EMAIL_RECIPIENT: 'feedback@qa.test',
    });
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        EmailModule,
      ],
    })
      .overrideProvider(ConfigService)
      .useValue(config)
      .overrideProvider(NodemailerEmailTransport)
      .useValue(primary)
      .overrideProvider(SendGridEmailTransport)
      .useValue(fallback)
      .compile();
    try {
      const email = module.get(EmailService);
      expect(
        await email.sendMarketingResubscribeRequest(
          'support@qa.test',
          'synthetic-request',
          'synthetic-account',
          'tradingTips',
          'local',
        ),
      ).toBe(false);
      expect(primary.send).toHaveBeenCalledTimes(1);
      expect(fallback.send).not.toHaveBeenCalled();
      expect(primary.send.mock.calls[0][0].to).toBe('support@qa.test');
      expect(primary.send.mock.calls[0][0].subject).toContain(
        'synthetic-request',
      );
      expect(
        await email.sendFeedbackEmail(
          'sender@example.invalid',
          'Synthetic feedback',
          'Test only',
        ),
      ).toBe(true);
      expect(primary.send).toHaveBeenCalledTimes(2);
      expect(fallback.send).toHaveBeenCalledTimes(1);
    } finally {
      await module.close();
    }
  });
});
