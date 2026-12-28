import { Queue } from 'bullmq';
import {
  JournalReminderProcessor,
  SEND_JOURNAL_REMINDERS_JOB,
} from './journal-reminder.processor';
import { JournalReminderService } from './journal-reminder.service';

describe('JournalReminderProcessor', () => {
  it('removes the old hourly definition before registering one minute repeat', async () => {
    const queue = {
      removeRepeatable: jest.fn().mockResolvedValue(true),
      add: jest.fn().mockResolvedValue({}),
    };
    const service = {
      sendDueReminders: jest.fn().mockResolvedValue(undefined),
    };
    const processor = new JournalReminderProcessor(
      service as unknown as JournalReminderService,
      queue as unknown as Queue,
    );
    await processor.onModuleInit();
    expect(queue.removeRepeatable).toHaveBeenCalledWith(
      SEND_JOURNAL_REMINDERS_JOB,
      { pattern: '0 * * * *', tz: 'UTC' },
      SEND_JOURNAL_REMINDERS_JOB,
    );
    expect(queue.add).toHaveBeenCalledWith(
      SEND_JOURNAL_REMINDERS_JOB,
      {},
      {
        jobId: SEND_JOURNAL_REMINDERS_JOB,
        repeat: { pattern: '* * * * *', tz: 'UTC' },
      },
    );
    expect(queue.removeRepeatable.mock.invocationCallOrder[0]).toBeLessThan(
      queue.add.mock.invocationCallOrder[0],
    );
    await processor.process();
    expect(service.sendDueReminders).toHaveBeenCalledTimes(1);
  });
});
