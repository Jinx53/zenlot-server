import {
  InjectQueue,
  OnWorkerEvent,
  Processor,
  WorkerHost,
} from '@nestjs/bullmq';
import { Logger, OnModuleInit } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { Job, Queue } from 'bullmq';
import {
  AuditRetentionResult,
  AuditRetentionService,
} from './audit-retention.service';

export const AUDIT_RETENTION_QUEUE = 'audit-retention';
export const AUDIT_RETENTION_JOB = 'delete-expired-audit-records';

/** Runs the security record clean-up daily, after the refresh-token purge. */
@Processor(AUDIT_RETENTION_QUEUE)
export class AuditRetentionProcessor
  extends WorkerHost
  implements OnModuleInit
{
  private readonly logger = new Logger(AuditRetentionProcessor.name);

  constructor(
    private readonly retention: AuditRetentionService,
    @InjectQueue(AUDIT_RETENTION_QUEUE) private readonly queue: Queue,
  ) {
    super();
  }

  async onModuleInit(): Promise<void> {
    try {
      // A fixed id keeps restarts and other servers from adding schedules.
      await this.queue.upsertJobScheduler(
        AUDIT_RETENTION_JOB,
        { pattern: '45 3 * * *', tz: 'UTC' },
        {
          name: AUDIT_RETENTION_JOB,
          opts: {
            attempts: 3,
            backoff: { type: 'exponential', delay: 60_000 },
          },
        },
      );
    } catch (error) {
      this.report('Could not schedule the security record clean-up', error);
    }
  }

  process(): Promise<AuditRetentionResult> {
    return this.retention.run();
  }

  /** Also covers runs that died without throwing, such as a killed server. */
  @OnWorkerEvent('failed')
  onFailed(_job: Job | undefined, error: Error): void {
    this.report('Security record clean-up failed', error);
  }

  private report(message: string, error: unknown): void {
    this.logger.error(message, error);
    Sentry.captureException(error, {
      extra: { context: 'AuditRetentionProcessor' },
    });
  }
}
