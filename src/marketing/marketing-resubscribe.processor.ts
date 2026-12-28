import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { resubscribeConfig } from './marketing-resubscribe-config';
import { MarketingResubscribeService } from './marketing-resubscribe.service';

export const MARKETING_RESUBSCRIBE_QUEUE = 'marketing-resubscribe';
const JOB = 'notify-marketing-review';

@Processor(MARKETING_RESUBSCRIBE_QUEUE)
export class MarketingResubscribeProcessor
  extends WorkerHost
  implements OnModuleInit
{
  constructor(
    @InjectQueue(MARKETING_RESUBSCRIBE_QUEUE) private readonly queue: Queue,
    private readonly config: ConfigService,
    private readonly service: MarketingResubscribeService,
  ) {
    super();
  }

  async onModuleInit() {
    if (!resubscribeConfig(this.config)) return;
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
    await this.service.processDue();
  }
}
