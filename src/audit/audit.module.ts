import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { AuditService } from './audit.service';
import { AuditRetentionService } from './audit-retention.service';
import {
  AUDIT_RETENTION_QUEUE,
  AuditRetentionProcessor,
} from './audit-retention.processor';
import { PrismaModule } from '../prisma/prisma.module';

@Module({
  imports: [
    PrismaModule,
    BullModule.registerQueue({ name: AUDIT_RETENTION_QUEUE }),
  ],
  providers: [AuditService, AuditRetentionService, AuditRetentionProcessor],
  exports: [AuditService],
})
export class AuditModule {}
