import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { AuditModule } from '../audit/audit.module';
import { EvaluationModule } from '../evaluation/evaluation.module';
import { PrismaModule } from '../prisma/prisma.module';
import { QuoteModule } from '../quote/quote.module';
import { UserModule } from '../user/user.module';
import {
  ImportController,
  ImportWebSessionController,
} from './import.controller';
import {
  IMPORT_CONFIG,
  ImportPipelineService,
} from './import-pipeline.service';
import { readImportConfig } from './import.config';
import { IMPORT_QUEUE } from './import.constants';
import { ImportProcessor } from './import.processor';
import { ImportService } from './import.service';
import { createImportStorage, ImportStorage } from './storage/import-storage';
import { ImportUndoService } from './undo.service';
import { ImportAccountCleanupService } from './import-account-cleanup.service';
import { ImportAuthGuard } from './web/import-auth.guard';
import { ImportWebSessionService } from './web/web-session.service';

/** MetaTrader 4 historical import (SCRUM-94). Ships dark behind IMPORT_* flags. */
@Module({
  imports: [
    PrismaModule,
    QuoteModule,
    EvaluationModule,
    UserModule,
    AuditModule,
    BullModule.registerQueue({ name: IMPORT_QUEUE }),
  ],
  controllers: [ImportController, ImportWebSessionController],
  providers: [
    {
      provide: IMPORT_CONFIG,
      inject: [ConfigService],
      useFactory: readImportConfig,
    },
    {
      provide: ImportStorage,
      inject: [ConfigService],
      useFactory: createImportStorage,
    },
    ImportService,
    ImportPipelineService,
    ImportUndoService,
    ImportProcessor,
    ImportWebSessionService,
    ImportAuthGuard,
    ImportAccountCleanupService,
  ],
  exports: [ImportStorage, ImportAccountCleanupService],
})
export class ImportModule {}
