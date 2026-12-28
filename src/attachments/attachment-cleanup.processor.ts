import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Logger, OnModuleInit } from '@nestjs/common';
import { Queue } from 'bullmq';
import type { PrismaClient } from '../../prisma/generated/prisma/client';
import { BACKGROUND_PRISMA } from '../prisma/background-prisma';
import { STORAGE } from './attachment-storage';
import type { AttachmentStorage } from './attachment-storage';

export const ATTACHMENT_CLEANUP_QUEUE = 'attachment-cleanup';
const BATCH = 100;

@Processor(ATTACHMENT_CLEANUP_QUEUE)
export class AttachmentCleanupProcessor
  extends WorkerHost
  implements OnModuleInit
{
  private readonly logger = new Logger(AttachmentCleanupProcessor.name);

  constructor(
    @Inject(BACKGROUND_PRISMA) private readonly prisma: PrismaClient,
    @InjectQueue(ATTACHMENT_CLEANUP_QUEUE) private readonly queue: Queue,
    @Inject(STORAGE) private readonly storage: AttachmentStorage,
  ) {
    super();
  }

  async onModuleInit() {
    await this.queue.upsertJobScheduler(
      'attachments-expire-pending',
      { pattern: '0 3 * * *', tz: 'UTC' },
      { name: 'expire-pending' },
    );
    await this.queue.upsertJobScheduler(
      'attachments-delete-objects',
      { every: 60_000 },
      { name: 'delete-objects' },
    );
  }

  async process(job: { name: string }) {
    if (job.name === 'expire-pending') {
      // The state and age predicates are checked again by Postgres on the
      // actual deletion. A finalized/moved attachment is never scavenged.
      const removed = await this.prisma.journalAttachment.deleteMany({
        where: {
          status: 'pending',
          tradeId: null,
          journalId: null,
          createdAt: { lte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
        },
      });
      await this.prisma.attachmentCancellation.deleteMany({
        where: { expiresAt: { lte: new Date() } },
      });
      this.logger.log(`Expired ${removed.count} unfinished attachment uploads`);
      return;
    }
    const due = await this.prisma.attachmentDeletion.findMany({
      where: { notBefore: { lte: new Date() } },
      orderBy: { notBefore: 'asc' },
      take: BATCH,
    });
    let failed = 0;
    for (const task of due) {
      // Never remove a ready object still owned by any note. Do not remove a
      // pending attempt's staging or inaccessible ready copy either. Ready
      // rows' staging keys are distinct and may be removed after expiry.
      const referenced = await this.prisma.journalAttachment.findFirst({
        where: {
          OR: [
            { objectKey: task.objectKey },
            { uploadKey: task.objectKey, status: 'pending' },
          ],
        },
        select: { id: true },
      });
      if (referenced) {
        await this.prisma.attachmentDeletion.deleteMany({
          where: { objectKey: task.objectKey },
        });
        continue;
      }
      try {
        await this.storage.delete(task.objectKey);
        await this.prisma.attachmentDeletion.deleteMany({
          where: { objectKey: task.objectKey },
        });
      } catch {
        failed++;
        // Do not discard a failed deletion. Backoff caps at one hour.
        const delay = Math.min(
          60 * 60_000,
          60_000 * 2 ** Math.min(task.attempts, 6),
        );
        await this.prisma.attachmentDeletion.updateMany({
          where: { objectKey: task.objectKey, attempts: task.attempts },
          data: {
            attempts: { increment: 1 },
            notBefore: new Date(Date.now() + delay),
          },
        });
      }
    }
    if (failed)
      this.logger.warn(
        `Attachment deletion retry scheduled for ${failed} object(s)`,
      );
    if (due.length === BATCH)
      this.logger.warn('Attachment deletion backlog exceeds one batch');
  }
}
