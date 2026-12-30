import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../../prisma/prisma.module';
import {
  ANALYTICS_DELETION_QUEUE,
  AnalyticsDeletionProcessor,
} from './analytics-deletion.processor';
import { AnalyticsDeletionService } from './analytics-deletion.service';
import { MixpanelDeletionClient } from './mixpanel-deletion.client';

/** Kept apart from AnalyticsModule, which many modules import only to track. */
@Module({
  imports: [
    PrismaModule,
    ConfigModule,
    BullModule.registerQueue({ name: ANALYTICS_DELETION_QUEUE }),
  ],
  providers: [
    AnalyticsDeletionProcessor,
    AnalyticsDeletionService,
    MixpanelDeletionClient,
  ],
})
export class AnalyticsDeletionModule {}
