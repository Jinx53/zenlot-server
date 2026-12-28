import { randomUUID } from 'node:crypto';
import { ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { PrismaPg } from '@prisma/adapter-pg';
import { Queue, Worker } from 'bullmq';
import { PrismaClient } from '../../prisma/generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ExpoPushService } from './expo-push.service';
import { PushTokenService } from './push-token.service';
import { NotificationPreferenceService } from './notification-preference.service';
import { NotificationInboxService } from './notification-inbox.service';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import {
  JournalReminderService,
  latestReminderDueDate,
  localDateHour,
  scheduledReminderOccurrence,
} from './journal-reminder.service';
import {
  JournalReminderProcessor,
  SEND_JOURNAL_REMINDERS_JOB,
} from './journal-reminder.processor';

const dbUrl = process.env.REMINDER_MINUTES_TEST_DB_URL ?? '';
const redisPort = Number(process.env.REMINDER_MINUTES_TEST_REDIS_PORT);
// Mutation/queue tests may target only disposable loopback services.
const integration =
  process.env.REMINDER_MINUTES_INTEGRATION === '1' &&
  /^postgresql:\/\/reminder_minutes_test:[^@]+@127\.0\.0\.1:\d+\/reminder_minutes_test$/.test(
    dbUrl,
  ) &&
  Number.isInteger(redisPort) &&
  redisPort > 1024 &&
  redisPort < 65536
    ? describe
    : describe.skip;

integration(
  'journal reminder minutes (HTTP, PostgreSQL, Redis; fake Expo)',
  () => {
    jest.setTimeout(120_000);
    let db: PrismaClient;
    let app: NestFastifyApplication;
    let inbox: NotificationInboxService;
    let preference: NotificationPreferenceService;
    let notifications: NotificationsService;
    const ids: string[] = [];
    const send = jest.fn().mockResolvedValue({
      sentTokens: ['synthetic-token'],
      invalidTokens: [],
    });

    const newUser = async (timezone = 'UTC') => {
      const user = await db.user.create({
        data: {
          email: `${randomUUID()}@example.invalid`,
          fname: 'Synthetic',
          lname: 'Reminder',
          role: 'trader',
          password: 'test-only',
          language: 'en',
          accountCurrency: 'USD',
          timezone,
          rules: {},
          tags: [],
        },
        select: { id: true },
      });
      ids.push(user.id);
      return user.id;
    };

    beforeAll(async () => {
      db = new PrismaClient({
        adapter: new PrismaPg({ connectionString: dbUrl }),
      });
      const prisma = db as unknown as PrismaService;
      inbox = new NotificationInboxService(prisma);
      preference = new NotificationPreferenceService(prisma);
      const pushTokens = {
        getEnabledTokens: jest
          .fn()
          .mockResolvedValue([{ token: 'synthetic-token' }]),
        markUsed: jest.fn().mockResolvedValue(undefined),
        disableTokens: jest.fn().mockResolvedValue(undefined),
      } as unknown as PushTokenService;
      notifications = new NotificationsService(
        prisma,
        { send } as unknown as ExpoPushService,
        pushTokens,
        preference,
        inbox,
        db,
      );
      const module = await Test.createTestingModule({
        controllers: [NotificationsController],
        providers: [
          { provide: NotificationPreferenceService, useValue: preference },
          { provide: PushTokenService, useValue: pushTokens },
        ],
      }).compile();
      app = module.createNestApplication<NestFastifyApplication>(
        new FastifyAdapter(),
      );
      // Never use a real account/token; this fixture only admits an ID it made.
      app
        .getHttpAdapter()
        .getInstance()
        .addHook('preHandler', (req, reply, done) => {
          const id = req.headers.accesstoken;
          if (typeof id !== 'string' || !ids.includes(id)) {
            void reply.status(401).send();
            return;
          }
          Object.assign(req, { user: { id } });
          done();
        });
      app.useGlobalPipes(
        new ValidationPipe({
          whitelist: true,
          forbidNonWhitelisted: true,
          transform: true,
        }),
      );
      await app.init();
      await app.getHttpAdapter().getInstance().ready();
    });
    afterEach(async () => {
      if (ids.length)
        await db.user.deleteMany({ where: { id: { in: ids.splice(0) } } });
      send.mockClear();
    });
    afterAll(async () => {
      if (app) await app.close();
      if (db) await db.$disconnect();
    });

    const call = (
      method: 'GET' | 'PUT',
      id: string,
      payload?: Record<string, unknown>,
    ) =>
      app.inject({
        method,
        url: '/notifications/preferences',
        headers: { accessToken: id },
        payload,
      });

    it('round-trips only five-minute increments and preserves unrelated legacy saves', async () => {
      const user = await newUser();
      const initial = await call('GET', user);
      expect(initial.statusCode).toBe(200);
      expect(initial.json()).toMatchObject({
        reminderHour: 20,
        reminderMinute: 0,
      });
      for (const minute of [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55]) {
        const response = await call('PUT', user, {
          reminderHour: 20,
          reminderMinute: minute,
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({
          reminderHour: 20,
          reminderMinute: minute,
        });
      }
      for (const minute of [-1, 1, 17, 59, 60, 5.5, null, '35']) {
        expect(
          (await call('PUT', user, { reminderMinute: minute })).statusCode,
        ).toBe(400);
      }
      for (const hour of [-1, 24, 1.5, null, '20']) {
        expect(
          (await call('PUT', user, { reminderHour: hour })).statusCode,
        ).toBe(400);
      }
      await expect(
        db.notificationPreference.update({
          where: { userId: user },
          data: { reminderMinute: 17 },
        }),
      ).rejects.toThrow();
      await call('PUT', user, { reminderHour: 20, reminderMinute: 35 });
      expect(
        (
          await call('PUT', user, { reminderHour: 20, pushEnabled: false })
        ).json(),
      ).toMatchObject({
        reminderHour: 20,
        reminderMinute: 35,
        pushEnabled: false,
      });
      expect(
        (await call('PUT', user, { reminderHour: 21 })).json(),
      ).toMatchObject({
        reminderHour: 21,
        reminderMinute: 0,
      });
      expect((await call('GET', user)).json()).toMatchObject({
        reminderHour: 21,
        reminderMinute: 0,
      });
      expect((await call('GET', randomUUID())).statusCode).toBe(401);
    });

    it('preserves reminder time and independent announcement consent across combined and concurrent saves', async () => {
      const user = await newUser();
      expect((await call('GET', user)).json()).toMatchObject({
        reminderHour: 20,
        reminderMinute: 0,
        announcements: true,
        announcementPushEnabled: false,
      });
      const combined = await call('PUT', user, {
        reminderHour: 20,
        reminderMinute: 35,
        announcementPushEnabled: true,
      });
      expect(combined.statusCode).toBe(200);
      expect(combined.json()).toMatchObject({
        reminderMinute: 35,
        announcements: true,
        announcementPushEnabled: true,
      });
      expect(
        (await call('PUT', user, { reminderMinute: 40 })).json(),
      ).toMatchObject({
        reminderMinute: 40,
        announcementPushEnabled: true,
      });
      const off = await call('PUT', user, { announcements: false });
      expect(off.json()).toMatchObject({
        reminderMinute: 40,
        announcements: false,
        announcementPushEnabled: false,
      });
      expect(
        (await call('PUT', user, { announcementPushEnabled: true })).statusCode,
      ).toBe(400);
      expect(
        (await call('PUT', user, { announcements: true })).json(),
      ).toMatchObject({
        reminderMinute: 40,
        announcements: true,
        announcementPushEnabled: false,
      });
      for (const key of ['announcements', 'announcementPushEnabled']) {
        expect((await call('PUT', user, { [key]: null })).statusCode).toBe(400);
      }
      const [consent, revoke] = await Promise.all([
        call('PUT', user, {
          reminderMinute: 45,
          announcementPushEnabled: true,
        }),
        call('PUT', user, { announcements: false }),
      ]);
      expect([200, 400]).toContain(consent.statusCode);
      expect(revoke.statusCode).toBe(200);
      const final = (await call('GET', user)).json<Record<string, unknown>>();
      expect(final).toMatchObject({
        announcements: false,
        announcementPushEnabled: false,
      });
      expect([40, 45]).toContain(final.reminderMinute);
      expect(send).not.toHaveBeenCalled();
    });

    it('replaces the old repeat schedule and executes a real minute worker without duplicate inbox or push', async () => {
      const service = new JournalReminderService(db, notifications);
      const other = new JournalReminderService(db, notifications);
      const now = new Date();
      const future = new Date(
        Math.ceil((now.getTime() + 10 * 60_000) / 300_000) * 300_000,
      );
      const dueInstant = new Date(
        Math.floor(now.getTime() / 300_000) * 300_000,
      );
      // Guarantee a nonzero persisted minute even at the top of an hour.
      if (dueInstant.getUTCMinutes() === 0) dueInstant.setUTCMinutes(-5);
      const dueLocal = localDateHour(dueInstant, 'UTC');
      const futureLocal = localDateHour(future, 'UTC');
      const dueUser = await newUser();
      const futureUser = await newUser();
      const disabledUser = await newUser();
      const boundary = new Date(now.getTime() - 3 * 86400000);
      await db.notificationPreference.createMany({
        data: [
          {
            userId: dueUser,
            reminderHour: dueLocal.hour,
            reminderMinute: dueLocal.minute,
            reminderNextCheckAt: new Date(now.getTime() - 1000),
            journalRemindersEnabledAt: boundary,
          },
          {
            userId: futureUser,
            reminderHour: futureLocal.hour,
            reminderMinute: futureLocal.minute,
            reminderNextCheckAt: new Date(now.getTime() - 1000),
            journalRemindersEnabledAt: boundary,
            lastReminderLocalDate: latestReminderDueDate(
              now,
              futureLocal.hour,
              futureLocal.minute,
              'UTC',
            ),
          },
          {
            userId: disabledUser,
            reminderHour: dueLocal.hour,
            reminderMinute: dueLocal.minute,
            journalReminders: false,
            reminderNextCheckAt: new Date(now.getTime() - 1000),
          },
        ],
      });
      const queueName = `journal-reminder-test-${randomUUID()}`;
      const connection = { host: '127.0.0.1', port: redisPort };
      const queue = new Queue(queueName, { connection });
      const one = new JournalReminderProcessor(service, queue);
      const two = new JournalReminderProcessor(other, queue);
      let worker: Worker | undefined;
      try {
        await queue.add(
          SEND_JOURNAL_REMINDERS_JOB,
          {},
          {
            jobId: SEND_JOURNAL_REMINDERS_JOB,
            repeat: { pattern: '0 * * * *', tz: 'UTC' },
          },
        );
        await Promise.all([one.onModuleInit(), two.onModuleInit()]);
        expect(await queue.getRepeatableJobs()).toEqual([
          expect.objectContaining({
            name: SEND_JOURNAL_REMINDERS_JOB,
            pattern: '* * * * *',
          }),
        ]);
        expect((await inbox.list(dueUser)).unreadCount).toBe(0);
        let processed = 0;
        worker = new Worker(
          queueName,
          async () => {
            await one.process();
            processed += 1;
          },
          { connection },
        );
        await worker.waitUntilReady();
        const deadline = Date.now() + 75_000;
        while (
          (await inbox.list(dueUser)).unreadCount === 0 &&
          Date.now() < deadline
        ) {
          await new Promise<void>((resolve) => setTimeout(resolve, 250));
        }
        // Require the real BullMQ-triggered job to deliver before manually
        // testing retries; a failed cron job cannot be rescued by the assertions.
        expect((await inbox.list(dueUser)).unreadCount).toBe(1);
        await worker.close();
        worker = undefined;
        expect(processed).toBeGreaterThanOrEqual(1);
        await Promise.all([
          service.sendDueReminders(),
          other.sendDueReminders(),
        ]);
        const event = await db.notificationInboxItem.findMany({
          where: { userId: dueUser },
        });
        expect(event).toHaveLength(1);
        expect(event[0].occurredAt).toEqual(
          scheduledReminderOccurrence(
            dueLocal.date,
            dueLocal.hour,
            'UTC',
            dueLocal.minute,
          ),
        );
        const completed = await db.notificationPreference.findUniqueOrThrow({
          where: { userId: dueUser },
        });
        expect(completed.lastReminderLocalDate).toBe(dueLocal.date);
        expect(completed.reminderClaimedAt).toBeNull();
        expect(completed.reminderNextCheckAt.getTime()).toBe(
          event[0].occurredAt.getTime() + 86400000,
        );
        expect((await inbox.list(futureUser)).unreadCount).toBe(0);
        expect((await inbox.list(disabledUser)).unreadCount).toBe(0);
        expect(
          (
            await db.notificationPreference.findUniqueOrThrow({
              where: { userId: futureUser },
            })
          ).reminderNextCheckAt,
        ).toEqual(future);
        expect(send).toHaveBeenCalledTimes(1);

        // Rollback may restore the hourly repeat only while paused, since its
        // worker cannot honor a saved nonzero minute.
        await queue.pause();
        expect(
          await queue.removeRepeatable(
            SEND_JOURNAL_REMINDERS_JOB,
            { pattern: '* * * * *', tz: 'UTC' },
            SEND_JOURNAL_REMINDERS_JOB,
          ),
        ).toBe(true);
        await queue.add(
          SEND_JOURNAL_REMINDERS_JOB,
          {},
          {
            jobId: SEND_JOURNAL_REMINDERS_JOB,
            repeat: { pattern: '0 * * * *', tz: 'UTC' },
          },
        );
        expect(await queue.isPaused()).toBe(true);
        expect(await queue.getRepeatableJobs()).toEqual([
          expect.objectContaining({
            name: SEND_JOURNAL_REMINDERS_JOB,
            pattern: '0 * * * *',
          }),
        ]);
        expect(
          (
            await db.notificationPreference.findUniqueOrThrow({
              where: { userId: dueUser },
            })
          ).reminderMinute,
        ).toBe(dueLocal.minute);
      } finally {
        if (worker) await worker.close();
        await queue.obliterate({ force: true });
        await queue.close();
      }
    });

    it('recomputes an edited minute and skips pre-opt-in occurrences; DST gap/fold use real instants', async () => {
      const user = await newUser('America/Toronto');
      await call('GET', user);
      const before = new Date();
      await call('PUT', user, {
        journalReminders: false,
        reminderHour: 1,
        reminderMinute: 35,
      });
      await call('PUT', user, { journalReminders: true });
      const updated = await db.notificationPreference.findUniqueOrThrow({
        where: { userId: user },
      });
      expect(updated.reminderNextCheckAt.getTime()).toBeGreaterThanOrEqual(
        before.getTime(),
      );
      expect(
        updated.journalRemindersEnabledAt.getTime(),
      ).toBeGreaterThanOrEqual(before.getTime());
      await new JournalReminderService(db, notifications).sendDueReminders(
        new Date(Date.now() + 1000),
      );
      expect((await inbox.list(user)).unreadCount).toBe(0);
      expect(send).not.toHaveBeenCalled();
      expect(
        scheduledReminderOccurrence(
          '2026-03-08',
          2,
          'America/Toronto',
          35,
        ).toISOString(),
      ).toBe('2026-03-08T07:35:00.000Z');
      expect(
        scheduledReminderOccurrence(
          '2026-11-01',
          1,
          'America/Toronto',
          35,
        ).toISOString(),
      ).toBe('2026-11-01T05:35:00.000Z');
    });
  },
);
