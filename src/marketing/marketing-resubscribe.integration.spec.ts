import { createHash, randomUUID } from 'node:crypto';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../prisma/generated/prisma/client';
import { AuthGuard } from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import { BACKGROUND_PRISMA } from '../prisma/background-prisma';
import { EmailService } from '../email/email.service';
import {
  EMAIL_TRANSPORT,
  EmailMessage,
} from '../email/interfaces/email-transport.interface';
import { MarketingController } from './marketing.controller';
import { MarketingConsentService } from './marketing-consent.service';
import { LoopsContactClient } from './loops-contact.client';
import { MarketingResubscribeService } from './marketing-resubscribe.service';
import { MarketingResubscribeAdminController } from './marketing-resubscribe-admin.controller';

const dbUrl = process.env.MARKETING_TEST_DB_URL ?? '';
const integration =
  process.env.MARKETING_INTEGRATION === '1' &&
  /^postgresql:\/\/marketing_test:[^@]+@127\.0\.0\.1:\d+\/marketing_test$/.test(
    dbUrl,
  )
    ? describe
    : describe.skip;
const fingerprint = (email: string) =>
  createHash('sha256').update(email).digest('hex');

type Fixture = { id: string; email: string; role: string };
integration(
  'marketing support review requests via actual HTTP and PostgreSQL, mocked email only',
  () => {
    jest.setTimeout(45_000);
    let db: PrismaClient;
    let app: NestFastifyApplication;
    let service: MarketingResubscribeService;
    let config: ConfigService;
    let admin: Fixture;
    let unlisted: Fixture;
    const identities = new Map<string, Fixture>();
    const allIds: string[] = [];
    const requestIds: string[] = [];
    const sent = jest
      .fn<Promise<void>, [EmailMessage]>()
      .mockResolvedValue(undefined);
    const user = async (role = 'trader', verified = true, prior = true) => {
      const f = await db.user.create({
        data: {
          email: `${randomUUID()}@example.invalid`,
          fname: 'Synthetic',
          lname: 'Review',
          role,
          password: 'synthetic-only',
          language: 'en',
          accountCurrency: 'USD',
          rules: {},
          tags: [],
          emailVerified: verified,
        },
        select: { id: true, email: true, role: true },
      });
      identities.set(f.id, f);
      allIds.push(f.id);
      if (prior)
        await db.marketingConsent.create({
          data: {
            userId: f.id,
            emailFingerprint: fingerprint(f.email),
            productUpdates: false,
            tradingTips: false,
            revision: 1,
            createAttemptedAt: new Date(),
            noticeVersion: 'marketing-consent-v1',
            syncState: 'synced',
          },
        });
      return f;
    };
    beforeAll(async () => {
      db = new PrismaClient({
        adapter: new PrismaPg({ connectionString: dbUrl }),
      });
      admin = await user('admin', true, false);
      unlisted = await user('admin', true, false);
      config = new ConfigService({
        LOOPS_MARKETING_RESUBSCRIBE_REQUESTS_ENABLED: 'true',
        LOOPS_MARKETING_ENABLED: 'false',
        LOOPS_MARKETING_SYNC_ENABLED: 'false',
        LOOPS_MARKETING_ENVIRONMENT: 'local',
        SENTRY_ENVIRONMENT: 'local',
        LOOPS_MARKETING_REQUEST_ADMIN_IDS: admin.id,
        LOOPS_MARKETING_REQUEST_SUPPORT_EMAIL: 'support@qa.test',
        EMAIL_PROVIDER: 'nodemailer',
        EMAIL_FROM: 'test@qa.test',
        SMTP_HOST: 'mailpit',
      });
      const module = await Test.createTestingModule({
        controllers: [MarketingController, MarketingResubscribeAdminController],
        providers: [
          MarketingResubscribeService,
          MarketingConsentService,
          LoopsContactClient,
          EmailService,
          { provide: ConfigService, useValue: config },
          { provide: BACKGROUND_PRISMA, useValue: db },
          { provide: EMAIL_TRANSPORT, useValue: { send: sent } },
        ],
      }).compile();
      app = module.createNestApplication<NestFastifyApplication>(
        new FastifyAdapter(),
      );
      app.useGlobalPipes(
        new ValidationPipe({
          whitelist: true,
          forbidNonWhitelisted: true,
          transform: true,
          transformOptions: { enableImplicitConversion: true },
        }),
      );
      app.useGlobalGuards(
        new AuthGuard(
          {
            verifyToken: (token: string) =>
              Promise.resolve(identities.get(token) ?? null),
          } as unknown as AuthService,
          new Reflector(),
        ),
      );
      await app.init();
      await app.getHttpAdapter().getInstance().ready();
      service = module.get(MarketingResubscribeService);
      jest
        .spyOn(global, 'fetch')
        .mockRejectedValue(new Error('Unexpected external fetch'));
    });
    afterAll(async () => {
      await app?.close();
      if (db) {
        await db.auditLog.deleteMany({
          where: {
            resourceId: { in: requestIds },
            resource: 'marketingResubscribeRequest',
          },
        });
        await db.user.deleteMany({ where: { id: { in: allIds } } });
        await db.marketingResubscribeRequest.deleteMany({
          where: { id: { in: requestIds } },
        });
        await db.marketingConsent.deleteMany({
          where: { userId: { in: allIds } },
        });
        await db.$disconnect();
      }
      jest.restoreAllMocks();
    });
    beforeEach(async () => {
      sent.mockReset().mockResolvedValue(undefined);
      await db.marketingResubscribeRequest.updateMany({
        where: { id: { in: requestIds }, status: 'pending' },
        data: { status: 'cancelled', notificationState: 'cancelled' },
      });
    });
    const call = async (
      method: 'GET' | 'POST' | 'PUT',
      url: string,
      actor?: Fixture,
      payload?: object,
    ) => {
      const response = await app.inject({
        method,
        url,
        ...(actor ? { headers: { accesstoken: actor.id } } : {}),
        ...(payload ? { payload } : {}),
      });
      return {
        status: response.statusCode,
        body: response.json<Record<string, unknown>>(),
      };
    };
    const request = async (
      actor: Fixture,
      topic = 'productUpdates',
      revision = 1,
    ) => {
      const result = await call(
        'POST',
        '/marketing/preferences/resubscribe-requests',
        actor,
        { topic, revision },
      );
      if (result.status === 200 && typeof result.body.id === 'string')
        requestIds.push(result.body.id);
      return result;
    };
    const resolve = (
      actor: Fixture,
      id: string,
      status = 'reviewed',
      environment = 'local',
    ) =>
      call(
        'POST',
        `/admin/marketing/resubscribe-requests/${id}/resolve`,
        actor,
        { status, environment },
      );
    const row = (id: string) =>
      db.marketingResubscribeRequest.findUniqueOrThrow({ where: { id } });

    it('requires verified account, explicit eligible off topic, strict revision and enabled sink', async () => {
      const a = await user();
      const b = await user('trader', false);
      const c = await user('trader', true, false);
      expect(
        (
          await call(
            'POST',
            '/marketing/preferences/resubscribe-requests',
            undefined,
            { topic: 'productUpdates', revision: 1 },
          )
        ).status,
      ).toBe(401);
      config.set('LOOPS_MARKETING_RESUBSCRIBE_REQUESTS_ENABLED', 'false');
      expect((await request(a)).status).toBe(503);
      config.set('LOOPS_MARKETING_RESUBSCRIBE_REQUESTS_ENABLED', 'true');
      expect((await request(b)).status).toBe(400);
      expect((await request(c)).status).toBe(409);
      expect((await request(a, 'other')).status).toBe(400);
      expect((await request(a, 'productUpdates', 0)).status).toBe(409);
      expect(
        (
          await call('POST', '/marketing/preferences/resubscribe-requests', a, {
            topic: 'productUpdates',
            revision: '1',
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await call('POST', '/marketing/preferences/resubscribe-requests', a, {
            topic: 'productUpdates',
            revision: 1,
            email: 'other@example.invalid',
          })
        ).status,
      ).toBe(400);
      await db.marketingConsent.update({
        where: { userId: a.id },
        data: { productUpdates: true },
      });
      expect((await request(a)).status).toBe(409);
      expect(sent).not.toHaveBeenCalled();
    });

    it('creates one durable request/audit and one internal notification despite duplicate submits/workers; never changes consent', async () => {
      const a = await user();
      const before = await db.marketingConsent.findUniqueOrThrow({
        where: { userId: a.id },
      });
      const [first, second] = await Promise.all([request(a), request(a)]);
      expect(first.status).toBe(200);
      expect(second.body).toEqual(first.body);
      const id = first.body.id as string;
      expect(first.body).toMatchObject({
        topic: 'productUpdates',
        status: 'pending',
      });
      expect((await request(a, 'productUpdates', 0)).body.id).toBe(id);
      const prefs = await call('GET', '/marketing/preferences', a);
      expect(prefs.body).toMatchObject({
        resubscribeRequestsEnabled: true,
        resubscribeRequests: [first.body],
        productUpdates: false,
        tradingTips: false,
      });
      expect(
        await db.auditLog.count({
          where: { resourceId: id, action: 'MARKETING_RESUBSCRIBE_REQUESTED' },
        }),
      ).toBe(1);
      expect(await row(id)).toMatchObject({ notificationState: 'pending' });
      expect(sent).not.toHaveBeenCalled();
      await Promise.all([service.processDue(), service.processDue()]);
      await service.processDue();
      expect(sent).toHaveBeenCalledTimes(1);
      const email = sent.mock.calls[0][0];
      expect(email).toMatchObject({
        to: 'support@qa.test',
        from: 'test@qa.test',
        noFallback: true,
      });
      expect(email.html).toContain(id);
      expect(email.html).toContain('Product Updates');
      expect(email.html).toContain(a.id);
      expect(email.html).not.toContain(a.email);
      expect(await row(id)).toMatchObject({ notificationState: 'sent' });
      expect(
        await db.marketingConsent.findUniqueOrThrow({
          where: { userId: a.id },
        }),
      ).toEqual(before);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('admin role, allowlist and environment scope; review/decline idempotent and cooldown without subscribing', async () => {
      const a = await user();
      const created = await request(a, 'tradingTips');
      const id = created.body.id as string;
      const url =
        '/admin/marketing/resubscribe-requests?environment=local&status=pending';
      expect((await call('GET', url, a)).status).toBe(403);
      expect((await call('GET', url, unlisted)).status).toBe(403);
      await db.user.update({
        where: { id: admin.id },
        data: { role: 'trader' },
      });
      try {
        expect((await call('GET', url, admin)).status).toBe(403);
      } finally {
        await db.user.update({
          where: { id: admin.id },
          data: { role: 'admin' },
        });
      }

      expect(
        (
          await call(
            'GET',
            '/admin/marketing/resubscribe-requests?environment=production',
            admin,
          )
        ).status,
      ).toBe(403);
      const list = await call('GET', url, admin);
      expect(list.status).toBe(200);
      expect(list.body.requests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id,
            topic: 'tradingTips',
            userId: a.id,
            notificationState: 'pending',
          }),
        ]),
      );
      expect(JSON.stringify(list.body)).not.toContain(a.email);
      const closed = await resolve(admin, id, 'declined');
      expect(closed.status).toBe(200);
      expect(closed.body).toMatchObject({
        status: 'declined',
        notificationState: 'cancelled',
        resolvedBy: admin.id,
      });
      expect((await resolve(admin, id, 'declined')).body).toEqual(closed.body);
      expect((await resolve(admin, id, 'reviewed')).status).toBe(409);
      expect((await request(a, 'tradingTips')).status).toBe(429);
      expect(
        await db.auditLog.count({
          where: { resourceId: id, action: 'MARKETING_RESUBSCRIBE_REVIEWED' },
        }),
      ).toBe(1);
      await service.processDue();
      expect(sent).not.toHaveBeenCalled();
      expect(
        await db.marketingConsent.findUniqueOrThrow({
          where: { userId: a.id },
        }),
      ).toMatchObject({
        productUpdates: false,
        tradingTips: false,
        revision: 1,
      });
      const unrelated = await call(
        'GET',
        '/marketing/preferences',
        await user(),
      );
      expect(unrelated.body.resubscribeRequests).toEqual([]);
      await db.marketingResubscribeRequest.update({
        where: { id },
        data: { requestedAt: new Date(Date.now() - 25 * 3600_000) },
      });
      expect((await request(a, 'tradingTips')).body.id).not.toBe(id);
    });

    it('ambiguous delivery never retries or falls back; crash attempts become unknown and requests remain pending', async () => {
      const a = await user();
      const first = await request(a);
      const id = first.body.id as string;
      sent.mockRejectedValueOnce(
        new Error('synthetic ambiguous SMTP response'),
      );
      await service.processDue();
      await service.processDue();
      expect(sent).toHaveBeenCalledTimes(1);
      expect(await row(id)).toMatchObject({
        notificationState: 'unknown',
        status: 'pending',
      });
      const second = await request(a, 'tradingTips');
      const otherId = second.body.id as string;
      await db.marketingResubscribeRequest.update({
        where: { id: otherId },
        data: {
          notificationState: 'sending',
          notificationAttemptedAt: new Date(Date.now() - 11 * 60_000),
        },
      });
      await service.processDue();
      expect(await row(otherId)).toMatchObject({
        notificationState: 'unknown',
        status: 'pending',
      });
      expect(sent).toHaveBeenCalledTimes(1);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('email change, verification loss, account deletion cancel and redact pending request, never send stale email', async () => {
      const a = await user();
      const id = (await request(a)).body.id as string;
      await db.user.update({
        where: { id: a.id },
        data: { email: `${randomUUID()}@example.invalid` },
      });
      expect(await row(id)).toMatchObject({
        status: 'cancelled',
        emailFingerprint: null,
        notificationState: 'cancelled',
      });
      const b = await user();
      const second = (await request(b)).body.id as string;
      await db.user.update({
        where: { id: b.id },
        data: { emailVerified: false },
      });
      expect(await row(second)).toMatchObject({ status: 'cancelled' });
      const c = await user();
      const third = (await request(c)).body.id as string;
      await db.user.delete({ where: { id: c.id } });
      expect(await row(third)).toMatchObject({
        status: 'cancelled',
        userId: null,
        emailFingerprint: null,
      });
      await service.processDue();
      expect(sent).not.toHaveBeenCalled();
    });
  },
);
