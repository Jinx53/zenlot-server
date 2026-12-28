import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { marketingConfig } from './marketing-config';
import { MarketingConsentService } from './marketing-consent.service';

export const MARKETING_QUEUE = 'marketing-consent';
const JOB = 'sync-marketing-consent';

@Processor(MARKETING_QUEUE)
export class MarketingProcessor extends WorkerHost implements OnModuleInit {
  constructor(
    @InjectQueue(MARKETING_QUEUE) private readonly queue: Queue,
    private readonly config: ConfigService,
    private readonly consent: MarketingConsentService,
  ) {
    super();
  }

  async onModuleInit() {
    if (!marketingConfig(this.config)) return;
    await this.queue.add(
      JOB,
      {},
      {
        jobId: JOB,
        repeat: { pattern: '* * * * *', tz: 'UTC' },
        removeOnComplete: 10,
        removeOnFail: 100,
      },
    );
  }

  async process() {
    await this.consent.processDue();
  }
}
