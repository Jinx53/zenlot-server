import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, OnModuleInit } from '@nestjs/common';
import { Queue } from 'bullmq';
import { AnalyticsDeletionService } from './analytics-deletion.service';

export const ANALYTICS_DELETION_QUEUE = 'analytics-deletion';
const JOB = 'process-analytics-deletions';

/** Deletes the Mixpanel data of deleted accounts (SCRUM-125), hourly. */
@Processor(ANALYTICS_DELETION_QUEUE)
export class AnalyticsDeletionProcessor
  extends WorkerHost
  implements OnModuleInit
{
  private readonly logger = new Logger(AnalyticsDeletionProcessor.name);

  constructor(
    @InjectQueue(ANALYTICS_DELETION_QUEUE) private readonly queue: Queue,
    private readonly deletions: AnalyticsDeletionService,
  ) {
    super();
  }

  async onModuleInit(): Promise<void> {
    if (!this.deletions.isConfigured)
      this.logger.warn(
        'MIXPANEL_DELETION_TOKEN or MIXPANEL_APP_TOKEN is not set: Mixpanel deletions are saved but not sent.',
      );
    await this.queue.upsertJobScheduler(
      JOB,
      { pattern: '20 * * * *', tz: 'UTC' },
      { name: JOB, opts: { removeOnComplete: 10, removeOnFail: 100 } },
    );
  }

  async process(): Promise<void> {
    await this.deletions.run();
  }
}
