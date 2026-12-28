import { Processor, WorkerHost, InjectQueue } from '@nestjs/bullmq';
import { Logger, OnModuleInit } from '@nestjs/common';
import { Queue } from 'bullmq';
import { JournalReminderService } from './journal-reminder.service';

export const JOURNAL_REMINDER_QUEUE = 'journal-reminder';
export const SEND_JOURNAL_REMINDERS_JOB = 'send-journal-reminders';

/**
 * One recurring minute trigger; the service consults its indexed due pointer,
 * not the whole opted-in population. Idempotent registration across instances
 * and the existing per-local-date lease/event key protect duplicate delivery.
 */
@Processor(JOURNAL_REMINDER_QUEUE)
export class JournalReminderProcessor
  extends WorkerHost
  implements OnModuleInit
{
  private readonly logger = new Logger(JournalReminderProcessor.name);

  constructor(
    private readonly reminderService: JournalReminderService,
    @InjectQueue(JOURNAL_REMINDER_QUEUE) private readonly queue: Queue,
  ) {
    super();
  }

  async onModuleInit(): Promise<void> {
    // The previous hourly repeat definition has a different BullMQ identity.
    // Remove only that exact definition, so hourly and minute jobs don't coexist
    // after upgrading. Any already queued legacy job runs the same safe sweep.
    await this.queue.removeRepeatable(
      SEND_JOURNAL_REMINDERS_JOB,
      { pattern: '0 * * * *', tz: 'UTC' },
      SEND_JOURNAL_REMINDERS_JOB,
    );
    await this.queue.add(
      SEND_JOURNAL_REMINDERS_JOB,
      {},
      {
        jobId: SEND_JOURNAL_REMINDERS_JOB,
        repeat: { pattern: '* * * * *', tz: 'UTC' },
      },
    );
  }

  async process(): Promise<void> {
    this.logger.debug('Running journaling reminder due sweep');
    await this.reminderService.sendDueReminders();
  }
}
