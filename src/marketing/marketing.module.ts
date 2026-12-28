import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { MarketingConsentService } from './marketing-consent.service';
import { LoopsContactClient } from './loops-contact.client';
import { MarketingController } from './marketing.controller';
import { LoopsWebhookController } from './loops-webhook.controller';
import { LoopsWebhookService } from './loops-webhook.service';
import { MarketingProcessor, MARKETING_QUEUE } from './marketing.processor';
import { EmailModule } from '../email/email.module';
import { MarketingResubscribeService } from './marketing-resubscribe.service';
import { MarketingResubscribeAdminController } from './marketing-resubscribe-admin.controller';
import {
  MarketingResubscribeProcessor,
  MARKETING_RESUBSCRIBE_QUEUE,
} from './marketing-resubscribe.processor';

@Module({
  imports: [
    EmailModule,
    BullModule.registerQueue(
      { name: MARKETING_QUEUE },
      { name: MARKETING_RESUBSCRIBE_QUEUE },
    ),
  ],
  controllers: [
    MarketingController,
    LoopsWebhookController,
    MarketingResubscribeAdminController,
  ],
  providers: [
    MarketingConsentService,
    LoopsContactClient,
    MarketingProcessor,
    LoopsWebhookService,
    MarketingResubscribeService,
    MarketingResubscribeProcessor,
  ],
})
export class MarketingModule {}
