import { randomUUID } from 'node:crypto';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../../prisma/generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RolesGuard } from '../../auth/roles.guard';
import { NotificationInboxService } from '../../notifications/notification-inbox.service';
import { NotificationPreferenceService } from '../../notifications/notification-preference.service';
import { PushTokenService } from '../../notifications/push-token.service';
import { ExpoPushService } from '../../notifications/expo-push.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { BroadcastService } from './broadcast.service';
import { BroadcastController } from './broadcast.controller';

const dbUrl = process.env.BROADCAST_TEST_DB_URL ?? '';
const integration =
  process.env.BROADCAST_INTEGRATION === '1' &&
  /^postgresql:\/\/broadcast_test:[^@]+@127\.0\.0\.1:\d+\/broadcast_test$/.test(
    dbUrl,
  )
    ? describe
    : describe.skip;

integration(
  'admin announcements via HTTP, PostgreSQL, concurrent worker, fake Expo only',
  () => {
    jest.setTimeout(60_000);
    let db: PrismaClient;
    let app: NestFastifyApplication;
    let service: BroadcastService;
    let config: ConfigService;
    let admin: { id: string; role: string };
    let recipient: { id: string; role: string };
    let inboxOnly: { id: string; role: string };
    let optedOut: { id: string; role: string };
    const ids: string[] = [];
    const sent = jest.fn().mockImplementation(async (tokens: string[]) => ({
      sentTokens: tokens,
      invalidTokens: [],
    }));
    const makeUser = async (role = 'trader') => {
      const user = await db.user.create({
        data: {
          email: `${randomUUID()}@example.invalid`,
          fname: 'Synthetic',
          lname: 'Broadcast',
          role,
          password: 'test-only',
          language: 'en',
          accountCurrency: 'USD',
          rules: {},
          tags: [],
        },
        select: { id: true, role: true },
      });
      ids.push(user.id);
      return user;
    };
    const call = async (
      method: 'GET' | 'POST',
      url: string,
      payload?: Record<string, unknown>,
      actor = admin,
    ) => {
      const response = await app.inject({
        method,
        url,
        ...(payload ? { payload } : {}),
        headers: { 'x-test-actor': actor.id },
      });
      return {
        status: response.statusCode,
        body: response.json<Record<string, unknown>>(),
      };
    };
    beforeAll(async () => {
      db = new PrismaClient({
        adapter: new PrismaPg({ connectionString: dbUrl }),
      });
      admin = await makeUser('admin');
      recipient = await makeUser();
      inboxOnly = await makeUser();
      optedOut = await makeUser();
      await db.notificationPreference.createMany({
        data: [
          { userId: recipient.id, announcementPushEnabled: true },
          { userId: inboxOnly.id, announcementPushEnabled: false },
          { userId: optedOut.id, announcements: false },
        ],
      });
      // Never valid transport tokens: the injected fake Expo sender is the sole path.
      await db.pushToken.createMany({
        data: [
          {
            userId: recipient.id,
            token: `synthetic-${randomUUID()}`,
            platform: 'ios',
          },
          {
            userId: inboxOnly.id,
            token: `synthetic-${randomUUID()}`,
            platform: 'android',
          },
        ],
      });
      config = new ConfigService({
        ADMIN_BROADCASTS_ENABLED: 'true',
        ADMIN_BROADCAST_ENVIRONMENT: 'staging',
        SENTRY_ENVIRONMENT: 'staging',
        NODE_ENV: 'production',
        ADMIN_BROADCAST_ADMIN_IDS: admin.id,
        ADMIN_BROADCAST_PUSH_ENABLED: 'true',
      });
      const prisma = db as unknown as PrismaService;
      const notifications = new NotificationsService(
        prisma,
        { send: sent } as unknown as ExpoPushService,
        new PushTokenService(prisma),
        new NotificationPreferenceService(prisma),
        new NotificationInboxService(prisma),
        db,
      );
      service = new BroadcastService(db, config, notifications);
      const module = await Test.createTestingModule({
        controllers: [BroadcastController],
        providers: [{ provide: BroadcastService, useValue: service }],
      })
        .overrideGuard(RolesGuard)
        .useValue({ canActivate: () => true })
        .compile();
      app = module.createNestApplication<NestFastifyApplication>(
        new FastifyAdapter(),
      );
      app.useGlobalGuards({
        canActivate(context) {
          const request = context.switchToHttp().getRequest<{
            headers: Record<string, string>;
            user: { id: string; role: string };
          }>();
          request.user =
            request.headers['x-test-actor'] === admin.id ? admin : recipient;
          return true;
        },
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
    afterAll(async () => {
      if (app) await app.close();
      if (db) {
        await db.adminBroadcast.deleteMany({ where: { createdBy: admin.id } });
        await db.user.deleteMany({ where: { id: { in: ids } } });
        await db.$disconnect();
      }
    });
    it('fails closed on wrong environment, role, flags and unexpected payload fields', async () => {
      expect(
        (
          await call(
            'GET',
            '/admin/broadcasts/capabilities?environment=production',
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await call(
            'GET',
            '/admin/broadcasts/capabilities?environment=staging',
            undefined,
            recipient,
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await call('POST', '/admin/broadcasts/preview', {
            environment: 'staging',
            requestId: randomUUID(),
            title: 'Test',
            body: 'Fixture',
            channel: 'inbox',
            userId: recipient.id,
          })
        ).status,
      ).toBe(400);
      config.set('ADMIN_BROADCASTS_ENABLED', 'false');
      expect(
        (
          await call(
            'GET',
            '/admin/broadcasts/capabilities?environment=staging',
          )
        ).status,
      ).toBe(503);
      config.set('ADMIN_BROADCASTS_ENABLED', 'true');
      expect(
        (
          await call(
            'GET',
            '/admin/broadcasts/capabilities?environment=staging',
          )
        ).body,
      ).toMatchObject({ environment: 'staging', pushEnabled: true });
    });
    it('snapshots eligible users, does not send until due, confirms once, retries/overlap never duplicate, honours push opt-in', async () => {
      const id = randomUUID();
      const time = new Date(Date.now() + 8_000).toISOString();
      const input = {
        environment: 'staging',
        requestId: id,
        title: 'Scheduled fixture',
        body: 'Synthetic service message',
        channel: 'inboxAndPush',
        scheduledAt: time,
      };
      const preview = await call('POST', '/admin/broadcasts/preview', input);
      expect(preview.status).toBe(201);
      expect(preview.body).toMatchObject({
        id,
        recipientCount: 3,
        pushEligibleCount: 1,
        status: 'draft',
      });
      expect(
        (await call('POST', '/admin/broadcasts/preview', input)).body,
      ).toMatchObject({ id, status: 'draft' });
      expect(
        (
          await call('POST', '/admin/broadcasts/preview', {
            ...input,
            title: 'Changed',
          })
        ).status,
      ).toBe(409);
      await service.processDue();
      expect(sent).not.toHaveBeenCalled();
      expect(
        (
          await call('POST', `/admin/broadcasts/${id}/confirm`, {
            environment: 'staging',
            expectedCount: 3,
            confirmation: 'SEND 3 PRODUCTION',
          })
        ).status,
      ).toBe(400);
      const confirm = {
        environment: 'staging',
        expectedCount: 3,
        confirmation: 'SEND 3 STAGING',
      };
      const [first, second] = await Promise.all([
        call('POST', `/admin/broadcasts/${id}/confirm`, confirm),
        call('POST', `/admin/broadcasts/${id}/confirm`, confirm),
      ]);
      expect([first.status, second.status]).toEqual([200, 200]);
      expect(
        await db.auditLog.count({
          where: { resourceId: id, action: 'ADMIN_BROADCAST_CONFIRMED' },
        }),
      ).toBe(1);
      const late = await makeUser();
      await db.notificationPreference.update({
        where: { userId: inboxOnly.id },
        data: { announcementPushEnabled: true },
      });
      await service.processDue();
      expect(sent).not.toHaveBeenCalled();
      const due = new Date(Date.parse(time) + 1000);
      await Promise.all([service.processDue(due), service.processDue(due)]);
      await service.processDue(due);
      const records = await db.notificationInboxItem.findMany({
        where: { eventKey: `broadcast:${id}` },
        select: { userId: true, title: true, category: true },
      });
      expect(records.map((x) => x.userId).sort()).toEqual(
        [admin.id, recipient.id, inboxOnly.id].sort(),
      );
      expect(records.every((x) => x.category === 'announcements')).toBe(true);
      expect(
        records.some((x) => x.userId === late.id || x.userId === optedOut.id),
      ).toBe(false);
      expect(sent).toHaveBeenCalledTimes(1);
      expect(
        (await db.adminBroadcast.findUniqueOrThrow({ where: { id } })).status,
      ).toBe('completed');
      expect(
        (await service.list(admin, 'staging')).find((r) => r.id === id),
      ).toMatchObject({
        totals: { recorded: 3, pushAccepted: 1, pushUncertain: 0, pending: 0 },
      });
    });
    it('invalidates an audience whose opt-in changed before confirmation and never dispatches a cancelled campaign', async () => {
      const id = randomUUID();
      const input = {
        environment: 'staging',
        requestId: id,
        title: 'Cancel fixture',
        body: 'Synthetic',
        channel: 'inbox',
      };
      const p = await call('POST', '/admin/broadcasts/preview', input);
      expect(p.status).toBe(201);
      const n = Number(p.body.recipientCount);
      const prefs = new NotificationPreferenceService(
        db as unknown as PrismaService,
      );
      await prefs.update(recipient.id, { announcements: false });
      expect(
        await db.notificationPreference.findUniqueOrThrow({
          where: { userId: recipient.id },
        }),
      ).toMatchObject({ announcements: false, announcementPushEnabled: false });
      expect(
        (
          await call('POST', `/admin/broadcasts/${id}/confirm`, {
            environment: 'staging',
            expectedCount: n,
            confirmation: `SEND ${n} STAGING`,
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await call('POST', `/admin/broadcasts/${id}/cancel`, {
            environment: 'staging',
          })
        ).status,
      ).toBe(200);
      await service.processDue();
      expect(
        await db.notificationInboxItem.count({
          where: { eventKey: `broadcast:${id}` },
        }),
      ).toBe(0);
    });
    it('test-only mode rejects all users and unapproved IDs; rechecks the allowlist at confirmation and dispatch', async () => {
      const target = await makeUser();
      config.set('ADMIN_BROADCAST_TEST_ONLY', 'true');
      config.set('ADMIN_BROADCAST_TEST_USER_IDS', target.id);
      try {
        expect(
          (
            await call(
              'GET',
              '/admin/broadcasts/capabilities?environment=staging',
            )
          ).body,
        ).toMatchObject({ testOnly: true, testAudienceAvailable: true });
        const base = {
          environment: 'staging',
          requestId: randomUUID(),
          title: 'Test-only fixture',
          body: 'Synthetic',
          channel: 'inbox',
        };
        expect(
          (
            await call('POST', '/admin/broadcasts/preview', {
              ...base,
              audience: 'all',
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await call('POST', '/admin/broadcasts/preview', {
              ...base,
              audience: 'test',
              testRecipientId: recipient.id,
            })
          ).status,
        ).toBe(403);
        const p = await call('POST', '/admin/broadcasts/preview', {
          ...base,
          audience: 'test',
          testRecipientId: target.id,
        });
        expect(p.status).toBe(201);
        expect(p.body).toMatchObject({
          audience: 'test',
          testRecipientId: target.id,
          recipientCount: 1,
        });
        config.set('ADMIN_BROADCAST_TEST_USER_IDS', inboxOnly.id);
        const confirmation = {
          environment: 'staging',
          expectedCount: 1,
          confirmation: 'SEND 1 STAGING',
        };
        expect(
          (
            await call(
              'POST',
              `/admin/broadcasts/${base.requestId}/confirm`,
              confirmation,
            )
          ).status,
        ).toBe(403);
        config.set('ADMIN_BROADCAST_TEST_USER_IDS', target.id);
        expect(
          (
            await call(
              'POST',
              `/admin/broadcasts/${base.requestId}/confirm`,
              confirmation,
            )
          ).status,
        ).toBe(200);
        config.set('ADMIN_BROADCAST_TEST_USER_IDS', '');
        await service.processDue();
        expect(
          (
            await db.adminBroadcast.findUniqueOrThrow({
              where: { id: base.requestId },
            })
          ).status,
        ).toBe('expired');
        expect(
          await db.notificationInboxItem.count({
            where: { eventKey: `broadcast:${base.requestId}` },
          }),
        ).toBe(0);
        config.set('ADMIN_BROADCAST_TEST_USER_IDS', target.id);
        const id = randomUUID();
        const next = await call('POST', '/admin/broadcasts/preview', {
          ...base,
          requestId: id,
          audience: 'test',
          testRecipientId: target.id,
        });
        expect(next.status).toBe(201);
        expect(
          (await call('POST', `/admin/broadcasts/${id}/confirm`, confirmation))
            .status,
        ).toBe(200);
        await Promise.all([service.processDue(), service.processDue()]);
        const records = await db.notificationInboxItem.findMany({
          where: { eventKey: `broadcast:${id}` },
          select: { userId: true },
        });
        expect(records).toEqual([{ userId: target.id }]);
        const listed = (await service.list(admin, 'staging')).find(
          (row) => row.id === id,
        );
        expect(listed).toMatchObject({
          audience: 'test',
          status: 'completed',
          totals: { recorded: 1 },
        });
        expect(listed).not.toHaveProperty('testRecipientId');
        // The campaign is still auditable after the synthetic user is erased;
        // the recipient row and identifier must cascade/null out.
        await db.user.delete({ where: { id: target.id } });
        expect(
          (await db.adminBroadcast.findUniqueOrThrow({ where: { id } }))
            .testRecipientId,
        ).toBeNull();
        expect(
          await db.adminBroadcastRecipient.count({
            where: { broadcastId: id },
          }),
        ).toBe(0);
      } finally {
        config.set('ADMIN_BROADCAST_TEST_ONLY', 'false');
        config.set('ADMIN_BROADCAST_TEST_USER_IDS', '');
      }
    });
    it('quiet hours and explicit push revocation suppress phone alerts, not inbox delivery', async () => {
      const target = await makeUser();
      const prefs = new NotificationPreferenceService(
        db as unknown as PrismaService,
      );
      await prefs.update(target.id, {
        announcements: true,
        announcementPushEnabled: true,
      });
      await db.pushToken.create({
        data: {
          userId: target.id,
          token: `synthetic-${randomUUID()}`,
          platform: 'ios',
        },
      });
      const utc = new Date();
      const nowMinute = utc.getUTCHours() * 60 + utc.getUTCMinutes();
      const hhmm = (minute: number) => {
        const m = (minute + 1440) % 1440;
        return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
      };
      await prefs.update(target.id, {
        quietHoursStart: hhmm(nowMinute - 10),
        quietHoursEnd: hhmm(nowMinute + 10),
      });
      config.set('ADMIN_BROADCAST_TEST_ONLY', 'true');
      config.set('ADMIN_BROADCAST_TEST_USER_IDS', target.id);
      try {
        const before = sent.mock.calls.length;
        const id = randomUUID();
        const preview = await call('POST', '/admin/broadcasts/preview', {
          environment: 'staging',
          requestId: id,
          title: 'Quiet fixture',
          body: 'Synthetic',
          channel: 'inboxAndPush',
          audience: 'test',
          testRecipientId: target.id,
        });
        expect(preview.body).toMatchObject({
          recipientCount: 1,
          pushEligibleCount: 1,
        });
        expect(
          (
            await call('POST', `/admin/broadcasts/${id}/confirm`, {
              environment: 'staging',
              expectedCount: 1,
              confirmation: 'SEND 1 STAGING',
            })
          ).status,
        ).toBe(200);
        await service.processDue();
        expect(
          await db.notificationInboxItem.count({
            where: { eventKey: `broadcast:${id}`, userId: target.id },
          }),
        ).toBe(1);
        expect(sent.mock.calls.length).toBe(before);
        expect(
          await db.adminBroadcastRecipient.findFirst({
            where: { broadcastId: id },
          }),
        ).toMatchObject({ status: 'recorded', pushStatus: 'skipped' });
        await prefs.update(target.id, { announcements: false });
        expect(
          await db.notificationPreference.findUniqueOrThrow({
            where: { userId: target.id },
          }),
        ).toMatchObject({
          announcements: false,
          announcementPushEnabled: false,
        });
        await expect(
          prefs.update(target.id, { announcementPushEnabled: true }),
        ).rejects.toThrow('Enable service announcements');
        await prefs.update(target.id, { announcements: true });
        expect(
          (
            await db.notificationPreference.findUniqueOrThrow({
              where: { userId: target.id },
            })
          ).announcementPushEnabled,
        ).toBe(false);
      } finally {
        config.set('ADMIN_BROADCAST_TEST_ONLY', 'false');
        config.set('ADMIN_BROADCAST_TEST_USER_IDS', '');
      }
    });
    it('production refuses test IDs and requires an exact typed production confirmation; no production dispatch', async () => {
      config.set('ADMIN_BROADCAST_ENVIRONMENT', 'production');
      config.set('SENTRY_ENVIRONMENT', 'production');
      config.set('ADMIN_BROADCAST_PUSH_ENABLED', 'false');
      config.set('ADMIN_BROADCAST_TEST_USER_IDS', recipient.id);
      try {
        const id = randomUUID();
        const base = {
          environment: 'production',
          requestId: id,
          title: 'Disposable production guard fixture',
          body: 'Synthetic',
          channel: 'inbox',
        };
        expect(
          (
            await call(
              'GET',
              '/admin/broadcasts/capabilities?environment=production',
            )
          ).body,
        ).toMatchObject({ testAudienceAvailable: false, pushEnabled: false });
        expect(
          (
            await call('POST', '/admin/broadcasts/preview', {
              ...base,
              audience: 'test',
              testRecipientId: recipient.id,
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await call('POST', '/admin/broadcasts/preview', {
              ...base,
              channel: 'inboxAndPush',
            })
          ).status,
        ).toBe(403);
        const p = await call('POST', '/admin/broadcasts/preview', base);
        expect(p.status).toBe(201);
        const n = Number(p.body.recipientCount);
        expect(
          (
            await call('POST', `/admin/broadcasts/${id}/confirm`, {
              environment: 'production',
              expectedCount: n,
              confirmation: `SEND ${n} STAGING`,
            })
          ).status,
        ).toBe(400);
        expect(
          (
            await call('POST', `/admin/broadcasts/${id}/confirm`, {
              environment: 'production',
              expectedCount: n,
              confirmation: `SEND ${n} PRODUCTION`,
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await call('POST', `/admin/broadcasts/${id}/cancel`, {
              environment: 'production',
            })
          ).status,
        ).toBe(200);
        expect(
          await db.notificationInboxItem.count({
            where: { eventKey: `broadcast:${id}` },
          }),
        ).toBe(0);
      } finally {
        config.set('ADMIN_BROADCAST_ENVIRONMENT', 'staging');
        config.set('SENTRY_ENVIRONMENT', 'staging');
        config.set('ADMIN_BROADCAST_PUSH_ENABLED', 'true');
        config.set('ADMIN_BROADCAST_TEST_USER_IDS', '');
      }
    });
  },
);
