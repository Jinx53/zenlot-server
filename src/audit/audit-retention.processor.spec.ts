import * as Sentry from '@sentry/nestjs';
import { Queue } from 'bullmq';
import {
  AUDIT_RETENTION_JOB,
  AuditRetentionProcessor,
} from './audit-retention.processor';
import { AuditRetentionService } from './audit-retention.service';

jest.mock('@sentry/nestjs', () => ({ captureException: jest.fn() }));

describe('AuditRetentionProcessor', () => {
  const setup = () => {
    const queue = { upsertJobScheduler: jest.fn().mockResolvedValue({}) };
    const retention = { run: jest.fn() };
    const processor = new AuditRetentionProcessor(
      retention as unknown as AuditRetentionService,
      queue as unknown as Queue,
    );
    jest.spyOn(processor['logger'], 'error').mockImplementation(() => {});
    return { queue, retention, processor };
  };
  beforeEach(() => jest.clearAllMocks());

  it('schedules one daily run under a fixed id', async () => {
    const { queue, processor } = setup();

    await processor.onModuleInit();

    expect(queue.upsertJobScheduler).toHaveBeenCalledWith(
      AUDIT_RETENTION_JOB,
      { pattern: '45 3 * * *', tz: 'UTC' },
      expect.objectContaining({ name: AUDIT_RETENTION_JOB }),
    );
  });

  it('reports a schedule failure without stopping the server', async () => {
    const { queue, processor } = setup();
    const error = new Error('redis down');
    queue.upsertJobScheduler.mockRejectedValue(error);

    await expect(processor.onModuleInit()).resolves.toBeUndefined();
    expect(Sentry.captureException).toHaveBeenCalledWith(
      error,
      expect.anything(),
    );
  });

  it('fails the job when the clean-up fails, and reports it', async () => {
    const { retention, processor } = setup();
    const error = new Error('database down');
    retention.run.mockRejectedValue(error);

    await expect(processor.process()).rejects.toBe(error);
    processor.onFailed(undefined, error);
    expect(Sentry.captureException).toHaveBeenCalledWith(
      error,
      expect.anything(),
    );
  });
});
