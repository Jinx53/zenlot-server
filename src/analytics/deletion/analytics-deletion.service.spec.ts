import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { AnalyticsDeletionService } from './analytics-deletion.service';
import { MixpanelDeletionError } from './mixpanel-deletion.client';

jest.mock('@sentry/nestjs', () => ({ captureMessage: jest.fn() }));

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const NOW = new Date('2027-02-01T00:00:00Z');

type Row = Record<string, any>;

/** Just enough of the table to run the job more than once against it. */
class FakeTable {
  rows: Row[] = [];
  findMany = jest.fn(() =>
    Promise.resolve(
      this.rows
        .filter((r) => r.status !== 'DONE' && r.nextAttemptAt <= new Date())
        .map((r) => ({ ...r })),
    ),
  );
  update = jest.fn(({ where, data }: Row) => {
    Object.assign(this.rows.find((r) => r.id === where.id)!, data);
    return Promise.resolve();
  });
  updateMany = jest.fn(({ where, data }: Row) => {
    const matches = this.rows.filter((r) =>
      where.id
        ? r.id === where.id &&
          r.status === where.status &&
          +r.nextAttemptAt === +where.nextAttemptAt
        : r.status !== 'DONE' &&
          !r.alertedAt &&
          r.createdAt <= where.createdAt.lte,
    );
    for (const r of matches) {
      const { attempts, ...rest } = data;
      Object.assign(r, rest);
      if (attempts) r.attempts += attempts.increment;
    }
    return Promise.resolve({ count: matches.length });
  });
}

describe('AnalyticsDeletionService', () => {
  let table: FakeTable;
  let env: Record<string, string | undefined>;
  let mixpanel: { create: jest.Mock; status: jest.Mock };
  let service: AnalyticsDeletionService;

  const row = (over: Row = {}): Row => ({
    id: 'app-1',
    userId: 'user-1',
    project: 'app',
    status: 'PENDING',
    trackingId: null,
    attempts: 0,
    nextAttemptAt: NOW,
    createdAt: NOW,
    alertedAt: null,
    ...over,
  });
  const newService = () => {
    const created = new AnalyticsDeletionService(
      { analyticsDeletion: table } as never,
      { get: (name: string) => env[name] } as unknown as ConfigService,
      mixpanel as never,
    );
    jest.spyOn(created as any, 'pause').mockResolvedValue(undefined);
    return created;
  };

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    table = new FakeTable();
    env = {
      MIXPANEL_APP_TOKEN: 'app-token',
      MIXPANEL_TOKEN: 'server-token',
      MIXPANEL_DELETION_TOKEN: 'secret',
    };
    mixpanel = {
      create: jest.fn().mockResolvedValue('task-1'),
      status: jest.fn().mockResolvedValue('PENDING'),
    };
    service = newService();
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    jest.mocked(Sentry.captureMessage).mockClear();
  });

  it('asks each project once, however often the job runs', async () => {
    table.rows = [row(), row({ id: 'server-1', project: 'server' })];

    await service.run();
    await service.run();

    expect(mixpanel.create.mock.calls).toEqual([
      [{ projectToken: 'app-token', deletionToken: 'secret' }, 'user-1'],
      [{ projectToken: 'server-token', deletionToken: 'secret' }, 'user-1'],
    ]);
    expect(table.rows[0]).toMatchObject({
      status: 'SUBMITTED',
      trackingId: 'task-1',
      nextAttemptAt: new Date(+NOW + DAY),
    });
  });

  it('asks once when two workers pick up the same task', async () => {
    table.rows = [row()];
    await Promise.all([service.run(), newService().run()]);
    expect(mixpanel.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['is empty', ''],
    ["is the app's", 'app-token'],
  ])(
    'sends one request when the server project %s',
    async (_label, serverToken) => {
      env.MIXPANEL_TOKEN = serverToken;
      table.rows = [row(), row({ id: 'server-1', project: 'server' })];

      await service.run();

      expect(mixpanel.create).toHaveBeenCalledTimes(1);
      expect(table.rows[1]).toMatchObject({ status: 'DONE', userId: null });
    },
  );

  it('waits while Mixpanel works, then forgets the account', async () => {
    table.rows = [row({ status: 'SUBMITTED', trackingId: 'task-1' })];

    await service.run();
    expect(table.rows[0]).toMatchObject({
      status: 'SUBMITTED',
      userId: 'user-1',
      nextAttemptAt: new Date(+NOW + DAY),
    });

    jest.setSystemTime(+NOW + DAY);
    mixpanel.status.mockResolvedValue('SUCCESS');
    await service.run();
    expect(table.rows[0]).toMatchObject({
      status: 'DONE',
      userId: null,
      trackingId: null,
      completedAt: new Date(+NOW + DAY),
    });
    expect(mixpanel.create).not.toHaveBeenCalled();
  });

  it('retries an outage later and later', async () => {
    table.rows = [row()];
    mixpanel.create.mockRejectedValue(new MixpanelDeletionError(0));

    for (const wait of [1, 2, 4, 8, 16, 24, 24]) {
      const at = Date.now();
      await service.run();
      expect(table.rows[0].nextAttemptAt).toEqual(new Date(at + wait * HOUR));
      jest.setSystemTime(at + wait * HOUR);
    }
    mixpanel.create.mockResolvedValue('task-2');
    await service.run();
    expect(table.rows[0]).toMatchObject({
      status: 'SUBMITTED',
      trackingId: 'task-2',
      attempts: 0,
    });
  });

  it.each(['FAILURE', 'REVOKED', 'NOT_FOUND'])(
    'asks again when Mixpanel ended with %s',
    async (status) => {
      table.rows = [row({ status: 'SUBMITTED', trackingId: 'task-1' })];
      mixpanel.status.mockResolvedValue(status);
      mixpanel.create.mockResolvedValue('task-2');

      await service.run();
      await service.run();

      expect(table.rows[0]).toMatchObject({
        status: 'SUBMITTED',
        trackingId: 'task-2',
      });
    },
  );

  it('stops and alerts when the deletion token is rejected', async () => {
    table.rows = [row(), row({ id: 'app-2', userId: 'user-2' })];
    mixpanel.create.mockRejectedValue(new MixpanelDeletionError(401));

    await service.run();

    expect(mixpanel.create).toHaveBeenCalledTimes(1);
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Mixpanel rejected the data deletion token',
      expect.anything(),
    );
    expect(table.rows[1].nextAttemptAt).toEqual(NOW);
  });

  it('stops without an alert when rate limited', async () => {
    table.rows = [row(), row({ id: 'app-2', userId: 'user-2' })];
    mixpanel.create.mockRejectedValue(new MixpanelDeletionError(429));
    await service.run();
    expect(mixpanel.create).toHaveBeenCalledTimes(1);
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  it.each(['MIXPANEL_APP_TOKEN', 'MIXPANEL_DELETION_TOKEN'])(
    'sends and closes nothing without %s, but still reports overdue requests once',
    async (name) => {
      env[name] = ' ';
      table.rows = [
        row({ createdAt: new Date(+NOW - 45 * DAY) }),
        row({ id: 'app-2', createdAt: new Date(+NOW - 44 * DAY) }),
        row({ id: 'server-1', project: 'server' }),
      ];

      await service.run();
      await service.run();

      expect(mixpanel.create).not.toHaveBeenCalled();
      expect(table.rows.every((r) => r.status === 'PENDING')).toBe(true);
      expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
      const [message, context] = jest.mocked(Sentry.captureMessage).mock
        .calls[0];
      expect(message).toBe('Mixpanel data deletion unfinished after 45 days');
      expect(context).toMatchObject({
        extra: { count: 1, isConfigured: false },
      });
      expect(JSON.stringify(context)).not.toContain('user-1');
    },
  );
});
