import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { AttachmentsController } from './attachments.controller';
import { AttachmentsService } from './attachments.service';
import { S3AttachmentStorage, STORAGE } from './attachment-storage';
import {
  ATTACHMENT_CLEANUP_QUEUE,
  AttachmentCleanupProcessor,
} from './attachment-cleanup.processor';

@Module({
  imports: [BullModule.registerQueue({ name: ATTACHMENT_CLEANUP_QUEUE })],
  controllers: [AttachmentsController],
  providers: [
    { provide: STORAGE, useClass: S3AttachmentStorage },
    AttachmentsService,
    AttachmentCleanupProcessor,
  ],
})
export class AttachmentsModule {}
