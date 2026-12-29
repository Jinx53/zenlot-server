import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Logger, OnModuleInit } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import {
  IMPORT_CONFIG,
  ImportPipelineService,
} from './import-pipeline.service';
import type { ImportConfig } from './import.config';
import {
  IMPORT_CLEANUP_JOB,
  IMPORT_COMMIT_JOB,
  IMPORT_DISPATCH_JOB,
  IMPORT_PARSE_JOB,
  IMPORT_QUEUE,
  RECEIPT_STATUS as S,
  importJobId,
} from './import.constants';
import { ImportService } from './import.service';

/**
 * Runs import jobs one at a time per worker (concurrency 1, TRD §4). Jobs
 * carry only a receipt id. A periodic dispatcher re-queues work Postgres says
 * is pending (Redis lost a job, a worker died mid-lease), and a cleanup pass
 * expires stale previews and deletes leftover raw objects.
 */
@Processor(IMPORT_QUEUE, { concurrency: 1 })
export class ImportProcessor extends WorkerHost implements OnModuleInit {
  private readonly logger = new Logger(ImportProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pipeline: ImportPipelineService,
    private readonly imports: ImportService,
    @InjectQueue(IMPORT_QUEUE) private readonly queue: Queue,
    @Inject(IMPORT_CONFIG) private readonly config: ImportConfig,
  ) {
    super();
  }

  async onModuleInit(): Promise<void> {
    await this.queue.add(
      IMPORT_DISPATCH_JOB,
      {},
      { jobId: IMPORT_DISPATCH_JOB, repeat: { every: 60_000 } },
    );
    await this.queue.add(
      IMPORT_CLEANUP_JOB,
      {},
      { jobId: IMPORT_CLEANUP_JOB, repeat: { every: 15 * 60_000 } },
    );
  }

  async process(job: Job<{ receiptId?: string }>): Promise<void> {
    switch (job.name) {
      case IMPORT_PARSE_JOB:
        if (!this.config.enabled) return;
        await this.pipeline.parse(job.data.receiptId!);
        return;
      case IMPORT_COMMIT_JOB:
        if (!this.config.commitEnabled) return;
        await this.pipeline.commit(job.data.receiptId!);
        return;
      case IMPORT_DISPATCH_JOB:
        await this.dispatch();
        await this.pipeline.drainPendingRegrades();
        return;
      case IMPORT_CLEANUP_JOB:
        await this.cleanup();
        return;
    }
  }

  /** Postgres is authoritative: re-queue anything pending or with a dead lease. */
  async dispatch(): Promise<void> {
    const now = new Date();
    const pending = await this.prisma.importReceipt.findMany({
      where: {
        OR: [
          {
            status: { in: [S.queued, S.failedRetryable] },
            attempts: { lt: 3 },
          },
          { status: S.confirming },
          {
            status: { in: [S.parsing, S.importing] },
            leaseExpiresAt: { lt: now },
          },
        ],
      },
      select: { id: true, status: true },
      take: 50,
    });
    for (const r of pending) {
      const job =
        r.status === S.confirming || r.status === S.importing
          ? IMPORT_COMMIT_JOB
          : IMPORT_PARSE_JOB;
      // A finished job keeps its id for a while; re-add under a retry suffix.
      const existing = await this.queue.getJob(importJobId(r.id, job));
      if (
        existing &&
        !(await existing.isCompleted()) &&
        !(await existing.isFailed())
      )
        continue;
      if (existing) await existing.remove().catch(() => undefined);
      await this.imports.enqueue(job, r.id);
    }
  }

  async cleanup(): Promise<void> {
    const now = new Date();
    // Expired, never-confirmed previews and abandoned uploads.
    const stale = await this.prisma.importReceipt.findMany({
      where: {
        status: {
          in: [S.uploading, S.queued, S.previewReady, S.failedRetryable],
        },
        expiresAt: { lt: now },
      },
      select: { id: true, storageKey: true, status: true },
      take: 200,
    });
    for (const r of stale) {
      const { count } = await this.prisma.importReceipt.updateMany({
        where: {
          id: r.id,
          status: {
            in: [S.uploading, S.queued, S.previewReady, S.failedRetryable],
          },
          // A worker may have parsed it since it was selected, giving the
          // new preview a fresh deadline: that preview stays.
          expiresAt: { lt: now },
        },
        data: { status: S.expired, version: { increment: 1 } },
      });
      // A worker may have claimed it meanwhile: only the expiry that won
      // removes the items and the uploaded file.
      if (!count) continue;
      await this.prisma.importItem.deleteMany({ where: { receiptId: r.id } });
      // An upload may still be storing its report: the key stays, and the
      // leftover pass below removes the object once the upload window passed.
      if (r.status !== S.uploading)
        await this.pipeline.deleteRawObject(r.id, r.storageKey);
    }
    // Raw objects still referenced by finished or failed receipts. A receipt
    // that changed within the upload window is left for later: its report may
    // still be in flight, and deleting now would let a late PUT land with no
    // reference left to clean it up.
    const leftovers = await this.prisma.importReceipt.findMany({
      where: {
        storageKey: { not: null },
        updatedAt: { lt: new Date(now.getTime() - this.config.uploadTtlMs) },
        status: {
          notIn: [S.uploading, S.queued, S.parsing, S.failedRetryable],
        },
      },
      select: { id: true, storageKey: true },
      take: 200,
    });
    for (const r of leftovers)
      await this.pipeline.deleteRawObject(r.id, r.storageKey);
    if (stale.length || leftovers.length) {
      this.logger.log(
        `Import cleanup: ${stale.length} expired, ${leftovers.length} objects`,
      );
    }
  }
}
