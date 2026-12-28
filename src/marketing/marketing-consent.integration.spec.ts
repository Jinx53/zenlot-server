import { randomUUID } from 'node:crypto';
import {
  ExecutionContext,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../prisma/generated/prisma/client';
import { BACKGROUND_PRISMA } from '../prisma/background-prisma';
import { LoopsContact, LoopsContactClient } from './loops-contact.client';
import { MarketingController } from './marketing.controller';
import { MarketingResubscribeService } from './marketing-resubscribe.service';
import { EmailService } from '../email/email.service';
import { MarketingConsentService } from './marketing-consent.service';

const dbUrl = process.env.MARKETING_TEST_DB_URL ?? '';
const integration =
  process.env.MARKETING_INTEGRATION === '1' &&
  /^postgresql:\/\/marketing_test:[^@]+@127\.0\.0\.1:\d+\/marketing_test$/.test(
    dbUrl,
  )
    ? describe
    : describe.skip;

type Payload = {
  userId?: string;
  email?: string;
  subscribed?: boolean;
  mailingLists?: Record<string, boolean>;
};

type Reply = {
  revision: number;
  productUpdates: boolean;
  tradingTips: boolean;
  syncState: string;
  enabled: boolean;
  canAddChoices: boolean;
  noticeVersion: string;
};

integration(
  'marketing consent over HTTP and PostgreSQL (mock provider only)',
  () => {
    jest.setTimeout(45_000);
    let db: PrismaClient;
    let app: NestFastifyApplication;
    let service: MarketingConsentService;
    let config: ConfigService;
    const ids: string[] = [];
    const contacts = new Map<string, LoopsContact>();
    const key = (id: string) => `zenlot-local:${id}`;
    const writes: { path: string; body: Payload }[] = [];
    let uncertainCreate = false;
    let afterCreate: ((id: string) => Promise<void>) | undefined;
    const respond = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), { status });

    beforeAll(async () => {
      db = new PrismaClient({
        adapter: new PrismaPg({ connectionString: dbUrl }),
      });
      config = new ConfigService({
        LOOPS_MARKETING_ENABLED: 'true',
        LOOPS_MARKETING_SYNC_ENABLED: 'true',
        LOOPS_MARKETING_ENVIRONMENT: 'local',
        SENTRY_ENVIRONMENT: 'local',
        LOOPS_API_KEY: 'synthetic-key',
        LOOPS_PRODUCT_UPDATES_LIST_ID: 'fake-product',
        LOOPS_TRADING_TIPS_LIST_ID: 'fake-tips',
      });
      jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
        if (typeof input !== 'string')
          throw new Error('Expected exact string URL');
        const url = new URL(input);
        expect(url.origin).toBe('https://app.loops.so');
        expect(url.pathname.startsWith('/api/v1/contacts/')).toBe(true);
        expect(init?.headers).toMatchObject({
          Authorization: 'Bearer synthetic-key',
        });
        const path = url.pathname.split('/').at(-1)!;
        if (path === 'find') {
          const found = [...contacts.values()].filter(
            (c) =>
              c.userId === url.searchParams.get('userId') ||
              c.email === url.searchParams.get('email'),
          );
          return respond(found);
        }
        if (typeof init?.body !== 'string')
          throw new Error('Expected JSON request body');
        const body = JSON.parse(init.body) as Payload;
        writes.push({ path, body });
        const id = body.userId!;
        if (path === 'create') {
          if (contacts.has(id)) return respond({}, 409);
          const contact = {
            id: randomUUID(),
            userId: id,
            email: body.email!,
            subscribed: body.subscribed!,
            mailingLists: body.mailingLists!,
          };
          contacts.set(id, contact);
          if (afterCreate) await afterCreate(id.replace(/^zenlot-local:/, ''));
          if (uncertainCreate) throw new Error('synthetic lost response');
          return respond({ success: true, id: contact.id });
        }
        if (path === 'update') {
          const contact = contacts.get(id);
          if (!contact) return respond({}, 400);
          if (body.subscribed !== undefined)
            contact.subscribed = body.subscribed;
          Object.assign(contact.mailingLists, body.mailingLists);
          return respond({ success: true, id: contact.id });
        }
        if (path === 'delete') {
          contacts.delete(id);
          return respond({ success: true });
        }
        throw new Error('Unexpected provider call');
      });
      const module = await Test.createTestingModule({
        controllers: [MarketingController],
        providers: [
          MarketingConsentService,
          LoopsContactClient,
          MarketingResubscribeService,
          {
            provide: EmailService,
            useValue: { sendMarketingResubscribeRequest: jest.fn() },
          },
          { provide: ConfigService, useValue: config },
          { provide: BACKGROUND_PRISMA, useValue: db },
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
      // Test-only synthetic session boundary; production uses existing global AuthGuard.
      app.useGlobalGuards({
        canActivate(context: ExecutionContext) {
          const request = context.switchToHttp().getRequest<{
            headers: Record<string, string>;
            user?: { id: string };
          }>();
          const id = request.headers['x-test-user'];
          if (!id || !ids.includes(id)) throw new UnauthorizedException();
          request.user = { id };
          return true;
        },
      });
      await app.init();
      await app.getHttpAdapter().getInstance().ready();
      service = module.get(MarketingConsentService);
    });
    afterAll(async () => {
      await app?.close();
      if (db) {
        await db.user.deleteMany({ where: { id: { in: ids } } });
        await db.marketingConsent.deleteMany({
          where: { userId: { in: ids } },
        });
        await db.$disconnect();
      }
      jest.restoreAllMocks();
    });
    beforeEach(async () => {
      await db.marketingConsent.updateMany({
        where: { userId: { in: ids } },
        data: { nextSyncAt: null },
      });
      writes.length = 0;
      uncertainCreate = false;
      afterCreate = undefined;
    });
    const user = async (verified = true) => {
      const created = await db.user.create({
        data: {
          email: `${randomUUID()}@example.invalid`,
          fname: 'Synthetic',
          lname: 'Marketing',
          role: 'trader',
          password: 'synthetic-only',
          language: 'en',
          accountCurrency: 'USD',
          rules: {},
          tags: [],
          emailVerified: verified,
        },
        select: { id: true, email: true },
      });
      ids.push(created.id);
      return created;
    };
    const call = async (
      method: 'PUT' | 'GET',
      id?: string,
      payload?: object,
    ) => {
      const r = await app.inject({
        method,
        url: '/marketing/preferences',
        ...(id ? { headers: { 'x-test-user': id } } : {}),
        ...(payload ? { payload } : {}),
      });
      return { status: r.statusCode, body: r.json<Reply>() };
    };
    const optIn = (id: string, choices: object, revision = 0) =>
      call('PUT', id, {
        revision,
        noticeVersion: 'marketing-consent-v1',
        ...choices,
      });
    const due = async (id: string) => {
      await db.marketingConsent.update({
        where: { userId: id },
        data: { nextSyncAt: new Date(0) },
      });
      await service.processDue();
    };
    const create = async (id: string) => {
      expect(
        (await optIn(id, { productUpdates: true, tradingTips: true })).status,
      ).toBe(200);
      await due(id);
      await due(id);
    };

    it('defaults off, no automatic consent, rejects disabled, unauthorized, unverified and malformed grants', async () => {
      const a = await user();
      const b = await user(false);
      expect((await call('GET')).status).toBe(401);
      expect((await call('GET', a.id)).body).toMatchObject({
        productUpdates: false,
        tradingTips: false,
        revision: 0,
      });
      config.set('LOOPS_MARKETING_SYNC_ENABLED', 'false');
      expect((await optIn(a.id, { productUpdates: true })).status).toBe(503);
      config.set('LOOPS_MARKETING_SYNC_ENABLED', 'true');
      expect((await optIn(b.id, { tradingTips: true })).status).toBe(400);
      expect(
        (await call('PUT', a.id, { revision: 0, productUpdates: true })).status,
      ).toBe(400);
      expect((await optIn(a.id, { productUpdates: null })).status).toBe(400);
      expect((await optIn(a.id, { productUpdates: 'true' })).status).toBe(400);
      expect((await optIn(a.id, { tradingTips: 'false' })).status).toBe(400);
      expect((await optIn(a.id, { tradingTips: 1 })).status).toBe(400);
      expect(
        (await optIn(a.id, { productUpdates: true, userId: b.id })).status,
      ).toBe(400);
      expect(
        await db.marketingConsent.count({
          where: { userId: { in: [a.id, b.id] } },
        }),
      ).toBe(0);
      expect(writes).toHaveLength(0);
    });

    it('does not advertise or accept affirmative choices while provider review is required, but allows withdrawal', async () => {
      const a = await user();
      expect((await optIn(a.id, { productUpdates: true })).status).toBe(200);
      await db.marketingConsent.update({
        where: { userId: a.id },
        data: { syncState: 'action-required', nextSyncAt: null },
      });
      expect((await call('GET', a.id)).body.canAddChoices).toBe(false);
      expect((await optIn(a.id, { tradingTips: true }, 1)).status).toBe(409);
      expect(
        (await call('PUT', a.id, { revision: 1, productUpdates: false }))
          .status,
      ).toBe(200);
      expect((await call('GET', a.id)).body.productUpdates).toBe(false);
      expect(writes).toHaveLength(0);
    });

    it('first consent creates exactly once; sends only verified identity and two list choices', async () => {
      const a = await user();
      const response = await optIn(a.id, {
        productUpdates: true,
        tradingTips: false,
      });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        productUpdates: true,
        tradingTips: false,
        revision: 1,
        syncState: 'pending',
      });
      expect(JSON.stringify(response.body)).not.toContain(a.email);
      expect(writes).toHaveLength(0);
      await Promise.all([service.processDue(), service.processDue()]);
      expect(writes).toEqual([
        {
          path: 'create',
          body: {
            userId: key(a.id),
            email: a.email,
            subscribed: true,
            mailingLists: { 'fake-product': true, 'fake-tips': false },
          },
        },
      ]);
      await due(a.id);
      expect(writes).toHaveLength(1);
      expect((await call('GET', a.id)).body).toMatchObject({
        syncState: 'synced',
        canAddChoices: false,
      });
      expect((await optIn(a.id, { tradingTips: true }, 1)).status).toBe(409);
      expect(
        (await call('PUT', a.id, { revision: 0, productUpdates: false }))
          .status,
      ).toBe(409);
    });

    it('external list unsubscribe and global opt-out win; never re-add either', async () => {
      const a = await user();
      await create(a.id);
      contacts.get(key(a.id))!.mailingLists['fake-tips'] = false;
      await due(a.id);
      expect((await call('GET', a.id)).body).toMatchObject({
        productUpdates: true,
        tradingTips: false,
        revision: 2,
      });
      expect((await optIn(a.id, { tradingTips: true }, 2)).status).toBe(409);
      contacts.get(key(a.id))!.subscribed = false;
      await due(a.id);
      expect((await call('GET', a.id)).body).toMatchObject({
        productUpdates: false,
        tradingTips: false,
        revision: 3,
      });
      expect(writes.filter((x) => x.path !== 'create')).toHaveLength(0);
    });

    it('explicit partial opt-out only sends false; full opt-out sends global false', async () => {
      const a = await user();
      await create(a.id);
      expect(
        (await call('PUT', a.id, { revision: 1, tradingTips: false })).status,
      ).toBe(200);
      await due(a.id);
      await due(a.id);
      expect(writes.at(-1)).toEqual({
        path: 'update',
        body: { userId: key(a.id), mailingLists: { 'fake-tips': false } },
      });
      expect(
        (await call('PUT', a.id, { revision: 2, productUpdates: false }))
          .status,
      ).toBe(200);
      await due(a.id);
      await due(a.id);
      expect(writes.at(-1)).toEqual({
        path: 'update',
        body: {
          userId: key(a.id),
          subscribed: false,
          mailingLists: { 'fake-product': false },
        },
      });
      expect(contacts.get(key(a.id))!.subscribed).toBe(false);
    });

    it('uncertain create and later missing remote record never perform positive retry', async () => {
      const a = await user();
      uncertainCreate = true;
      expect((await optIn(a.id, { productUpdates: true })).status).toBe(200);
      await due(a.id);
      uncertainCreate = false;
      await due(a.id);
      contacts.delete(key(a.id));
      await due(a.id);
      expect((await call('GET', a.id)).body).toMatchObject({
        productUpdates: false,
        syncState: 'blocked',
      });
      expect(writes.filter((w) => w.path === 'create')).toHaveLength(1);
      expect((await optIn(a.id, { productUpdates: true }, 2)).status).toBe(409);
    });

    it('email change and hard deletion revoke consent atomically; remote deletion survives removed user', async () => {
      const a = await user();
      await create(a.id);
      await db.user.update({
        where: { id: a.id },
        data: { email: `${randomUUID()}@example.invalid` },
      });
      const row = await db.marketingConsent.findUniqueOrThrow({
        where: { userId: a.id },
      });
      expect(row).toMatchObject({
        productUpdates: false,
        tradingTips: false,
        needsDeletion: true,
        revision: 2,
      });
      expect(row.productUpdatesRevokedAt).toBeInstanceOf(Date);
      await due(a.id);
      expect(contacts.has(key(a.id))).toBe(false);
      const b = await user();
      await create(b.id);
      await db.user.delete({ where: { id: b.id } });
      expect(
        await db.marketingConsent.findUnique({ where: { userId: b.id } }),
      ).toMatchObject({ needsDeletion: true, productUpdates: false });
      await due(b.id);
      expect(contacts.has(key(b.id))).toBe(false);
    });

    it('concurrent opt-out while create is in flight is not overwritten and is reconciled', async () => {
      const a = await user();
      afterCreate = async (id) => {
        if (id === a.id)
          expect(
            (await call('PUT', a.id, { revision: 1, productUpdates: false }))
              .status,
          ).toBe(200);
      };
      expect((await optIn(a.id, { productUpdates: true })).status).toBe(200);
      await due(a.id);
      afterCreate = undefined;
      expect((await call('GET', a.id)).body).toMatchObject({
        productUpdates: false,
        revision: 2,
      });
      await due(a.id);
      await due(a.id);
      expect(contacts.get(key(a.id))?.subscribed).toBe(false);
      expect(writes.filter((w) => w.path === 'create')).toHaveLength(1);
    });
  },
);
