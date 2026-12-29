import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { EmailModule } from '../email/email.module';
import { PrismaModule } from '../prisma/prisma.module';
import { readExportConfig } from './export.config';
import { EXPORT_QUEUE } from './export.constants';
import {
  ExportController,
  ExportDownloadController,
} from './export.controller';
import { ExportProcessor } from './export.processor';
import { EXPORT_CONFIG, ExportService } from './export.service';
import { createExportStorage, ExportStorage } from './storage/export-storage';

/** Excel report export (SCRUM-101). Ships dark behind EXPORT_ENABLED. */
@Module({
  imports: [
    PrismaModule,
    EmailModule,
    BullModule.registerQueue({
      name: EXPORT_QUEUE,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 30_000 },
        removeOnComplete: 1000,
        removeOnFail: 3500,
      },
    }),
  ],
  controllers: [ExportController, ExportDownloadController],
  providers: [
    {
      provide: EXPORT_CONFIG,
      inject: [ConfigService],
      useFactory: readExportConfig,
    },
    {
      provide: ExportStorage,
      inject: [ConfigService],
      useFactory: createExportStorage,
    },
    ExportService,
    ExportProcessor,
  ],
  exports: [ExportService],
})
export class ExportModule {}
