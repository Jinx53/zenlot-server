import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { broadcastEnvironment } from './broadcast-config';
import { BroadcastService } from './broadcast.service';

export const ADMIN_BROADCAST_QUEUE = 'admin-broadcast';
const SWEEP_JOB = 'admin-broadcast-sweep';

@Processor(ADMIN_BROADCAST_QUEUE)
export class BroadcastProcessor extends WorkerHost implements OnModuleInit {
  constructor(
    @InjectQueue(ADMIN_BROADCAST_QUEUE) private readonly queue: Queue,
    private readonly config: ConfigService,
    private readonly broadcasts: BroadcastService,
  ) {
    super();
  }

  async onModuleInit(): Promise<void> {
    if (!broadcastEnvironment(this.config)) return;
    await this.queue.add(
      SWEEP_JOB,
      {},
      {
        jobId: SWEEP_JOB,
        repeat: { pattern: '* * * * *', tz: 'UTC' },
        removeOnComplete: 10,
        removeOnFail: 100,
      },
    );
  }

  async process(): Promise<void> {
    await this.broadcasts.processDue();
  }
}
