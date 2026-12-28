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
    const sent = jest
      .fn()
      .mockImplementation(async (tokens: string[]) => ({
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
        body: response.json() as Record<string, unknown>,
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
          const request = context
            .switchToHttp()
            .getRequest<{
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
      await db.notificationPreference.update({
        where: { userId: recipient.id },
        data: { announcements: false },
      });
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
  },
);
