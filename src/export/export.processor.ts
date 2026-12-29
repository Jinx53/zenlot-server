import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, OnModuleInit } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import {
  EXPORT_EXPIRE_JOB,
  EXPORT_GENERATE_JOB,
  EXPORT_QUEUE,
  EXPORT_SWEEP_JOB,
} from './export.constants';
import { ExportService } from './export.service';

/**
 * Builds exports off the request path, so a large report never blocks the
 * app, and deletes each file when its 24-hour link expires. A periodic sweep
 * catches anything a lost delayed job missed. One export builds at a time
 * per process, which keeps the worker's memory bounded inside the API.
 */
@Processor(EXPORT_QUEUE, { concurrency: 1 })
export class ExportProcessor extends WorkerHost implements OnModuleInit {
  private readonly logger = new Logger(ExportProcessor.name);

  constructor(
    private readonly exports: ExportService,
    @InjectQueue(EXPORT_QUEUE) private readonly queue: Queue,
  ) {
    super();
  }

  async onModuleInit(): Promise<void> {
    await this.queue.add(
      EXPORT_SWEEP_JOB,
      {},
      { jobId: EXPORT_SWEEP_JOB, repeat: { every: 15 * 60_000 } },
    );
  }

  async process(
    job: Job<{ exportId?: string; objectKey?: string }>,
  ): Promise<void> {
    switch (job.name) {
      case EXPORT_GENERATE_JOB: {
        const attempts = job.opts.attempts ?? 1;
        await this.exports.generate(
          job.data.exportId!,
          job.attemptsMade + 1 >= attempts,
        );
        return;
      }
      case EXPORT_EXPIRE_JOB:
        await this.exports.expire(job.data.exportId!, job.data.objectKey);
        return;
      case EXPORT_SWEEP_JOB:
        await this.exports.sweep();
        return;
      default:
        this.logger.warn(`Unknown export job ${job.name}`);
    }
  }
}
