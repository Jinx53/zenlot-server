import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { MarketingConsentService } from './marketing-consent.service';
import { LoopsContactClient } from './loops-contact.client';
import { MarketingController } from './marketing.controller';
import { LoopsWebhookController } from './loops-webhook.controller';
import { LoopsWebhookService } from './loops-webhook.service';
import { MarketingProcessor, MARKETING_QUEUE } from './marketing.processor';

@Module({
  imports: [BullModule.registerQueue({ name: MARKETING_QUEUE })],
  controllers: [MarketingController, LoopsWebhookController],
  providers: [
    MarketingConsentService,
    LoopsContactClient,
    MarketingProcessor,
    LoopsWebhookService,
  ],
})
export class MarketingModule {}
