import { createHash, createHmac, randomUUID } from 'node:crypto';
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
import { LoopsWebhookController } from './loops-webhook.controller';
import { LoopsWebhookService } from './loops-webhook.service';

const dbUrl = process.env.MARKETING_TEST_DB_URL ?? '';
const integration =
  process.env.MARKETING_INTEGRATION === '1' &&
  /^postgresql:\/\/marketing_test:[^@]+@127\.0\.0\.1:\d+\/marketing_test$/.test(
    dbUrl,
  )
    ? describe
    : describe.skip;

const key = Buffer.alloc(32, 19); // synthetic test key only
const wrongKey = Buffer.alloc(32, 23);
const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');

type Fixture = { id: string; email: string; contactId: string };
const epoch = () => Math.floor(Date.now() / 1000);

integration(
  'signed Loops revocation webhook with raw Fastify body and real PostgreSQL',
  () => {
    jest.setTimeout(45_000);
    let db: PrismaClient;
    let app: NestFastifyApplication;
    let config: ConfigService;
    const ids: string[] = [];
    const receipts: string[] = [];

    beforeAll(async () => {
      db = new PrismaClient({
        adapter: new PrismaPg({ connectionString: dbUrl }),
      });
      config = new ConfigService({
        LOOPS_MARKETING_WEBHOOK_ENABLED: 'true',
        LOOPS_MARKETING_ENABLED: 'false',
        LOOPS_MARKETING_SYNC_ENABLED: 'false',
        LOOPS_MARKETING_ENVIRONMENT: 'local',
        SENTRY_ENVIRONMENT: 'local',
        LOOPS_PRODUCT_UPDATES_LIST_ID: 'fake-product',
        LOOPS_TRADING_TIPS_LIST_ID: 'fake-tips',
        LOOPS_SIGNING_SECRET: `whsec_${key.toString('base64')}`,
      });
      const module = await Test.createTestingModule({
        controllers: [LoopsWebhookController],
        providers: [
          LoopsWebhookService,
          { provide: ConfigService, useValue: config },
          { provide: BACKGROUND_PRISMA, useValue: db },
        ],
      }).compile();
      app = module.createNestApplication<NestFastifyApplication>(
        new FastifyAdapter(),
        { rawBody: true },
      );
      // Actual global auth logic: public to provider, signature not app token.
      app.useGlobalGuards(
        new AuthGuard(
          {
            verifyToken: () => Promise.resolve(null),
          } as unknown as AuthService,
          new Reflector(),
        ),
      );
      await app.init();
      await app.getHttpAdapter().getInstance().ready();
    });
    afterAll(async () => {
      await app?.close();
      if (db) {
        await db.user.deleteMany({ where: { id: { in: ids } } });
        await db.marketingConsent.deleteMany({
          where: { userId: { in: ids } },
        });
        await db.marketingWebhookReceipt.deleteMany({
          where: { eventIdDigest: { in: receipts } },
        });
        await db.$disconnect();
      }
    });
    const fixture = async (): Promise<Fixture> => {
      const user = await db.user.create({
        data: {
          email: `${randomUUID()}@example.invalid`,
          fname: 'Synthetic',
          lname: 'Webhook',
          role: 'trader',
          password: 'fixture',
          language: 'en',
          accountCurrency: 'USD',
          rules: {},
          tags: [],
          emailVerified: true,
        },
        select: { id: true, email: true },
      });
      ids.push(user.id);
      const contactId = randomUUID();
      await db.marketingConsent.create({
        data: {
          userId: user.id,
          emailFingerprint: digest(user.email),
          productUpdates: true,
          tradingTips: true,
          revision: 1,
          noticeVersion: 'marketing-consent-v1',
          productUpdatesAt: new Date(),
          tradingTipsAt: new Date(),
          createAttemptedAt: new Date(),
          providerContactId: contactId,
          syncState: 'synced',
        },
      });
      return { ...user, contactId };
    };
    function payload(f: Fixture, name: string, listId?: string) {
      return {
        eventName: name,
        eventTime: epoch(),
        webhookSchemaVersion: '1.0.0',
        contactIdentity: {
          id: f.contactId,
          email: f.email,
          userId: `zenlot-local:${f.id}`,
        },
        ...(listId ? { mailingList: { id: listId } } : {}),
      };
    }
    const send = async (
      body: object | string,
      options: {
        id?: string;
        at?: number;
        signKey?: Buffer;
        tamper?: string;
        unsigned?: boolean;
        rotate?: boolean;
      } = {},
    ) => {
      const id = options.id ?? randomUUID();
      receipts.push(digest(id));
      const timestamp = String(options.at ?? epoch());
      const raw = typeof body === 'string' ? body : JSON.stringify(body);
      const signature = createHmac('sha256', options.signKey ?? key)
        .update(`${id}.${timestamp}.`)
        .update(raw)
        .digest('base64');
      const r = await app.inject({
        method: 'POST',
        url: '/marketing/webhooks/loops',
        payload: options.tamper ?? raw,
        headers: {
          'content-type': 'application/json',
          ...(options.unsigned
            ? {}
            : {
                'webhook-id': id,
                'webhook-timestamp': timestamp,
                'webhook-signature': options.rotate
                  ? `v1,${Buffer.alloc(32).toString('base64')} v1,${signature}`
                  : `v1,${signature}`,
              }),
        },
      });
      return { status: r.statusCode, id };
    };
    const row = (f: Fixture) =>
      db.marketingConsent.findUniqueOrThrow({ where: { userId: f.id } });

    it('fails closed without config, signature, correct raw bytes or fresh timestamp', async () => {
      const f = await fixture();
      const body = payload(f, 'contact.unsubscribed');
      config.set('LOOPS_MARKETING_WEBHOOK_ENABLED', 'false');
      expect((await send(body)).status).toBe(503);
      config.set('LOOPS_MARKETING_WEBHOOK_ENABLED', 'true');
      expect((await send(body, { unsigned: true })).status).toBe(401);
      expect((await send(body, { signKey: wrongKey })).status).toBe(401);
      expect((await send(body, { at: epoch() - 301 })).status).toBe(401);
      expect((await send(body, { at: epoch() + 301 })).status).toBe(401);
      expect(
        (await send(body, { tamper: JSON.stringify(body, null, 2) })).status,
      ).toBe(401);
      expect(await row(f)).toMatchObject({
        productUpdates: true,
        tradingTips: true,
        revision: 1,
      });
    });

    it('revokes named list only, accepts rotated signature, and deduplicates same or new event IDs', async () => {
      const f = await fixture();
      const body = payload(f, 'contact.mailingList.unsubscribed', 'fake-tips');
      const first = await send(body, { rotate: true });
      expect(first.status).toBe(200);
      const after = await row(f);
      expect(after).toMatchObject({
        productUpdates: true,
        tradingTips: false,
        revision: 2,
        syncState: 'pending',
      });
      expect(after.tradingTipsRevokedAt).toBeInstanceOf(Date);
      expect((await send(body, { id: first.id })).status).toBe(200);
      expect((await send(body)).status).toBe(200);
      expect(await row(f)).toEqual(after);
      expect(
        await db.marketingWebhookReceipt.count({
          where: { eventIdDigest: digest(first.id) },
        }),
      ).toBe(1);
    });

    it('ignores unrelated list, identity, provider contact ID, wrong environment and positive events', async () => {
      const f = await fixture();
      const signedList = payload(
        f,
        'contact.mailingList.unsubscribed',
        'other-list',
      );
      const global = payload(f, 'contact.unsubscribed');
      for (const body of [
        signedList,
        {
          ...global,
          contactIdentity: {
            ...global.contactIdentity,
            email: 'other@example.invalid',
          },
        },
        {
          ...global,
          contactIdentity: { ...global.contactIdentity, id: randomUUID() },
        },
        {
          ...global,
          contactIdentity: {
            ...global.contactIdentity,
            userId: `zenlot-production:${f.id}`,
          },
        },
        {
          ...global,
          contactIdentity: { ...global.contactIdentity, userId: null },
        },
        { ...global, eventTime: epoch() - 1000 },
        payload(f, 'contact.mailingList.subscribed', 'fake-product'),
      ])
        expect((await send(body)).status).toBe(200);
      expect(await row(f)).toMatchObject({
        productUpdates: true,
        tradingTips: true,
        revision: 1,
      });
    });

    it('global revoke and remote deletion are monotonic, ignore late/list/positive events; no outbound flags required', async () => {
      const f = await fixture();
      expect((await send(payload(f, 'contact.unsubscribed'))).status).toBe(200);
      expect(await row(f)).toMatchObject({
        productUpdates: false,
        tradingTips: false,
        revision: 2,
      });
      expect((await send(payload(f, 'contact.deleted'))).status).toBe(200);
      const blocked = await row(f);
      expect(blocked).toMatchObject({
        productUpdates: false,
        tradingTips: false,
        revision: 3,
        syncState: 'blocked',
        nextSyncAt: null,
      });
      expect(
        (
          await send(
            payload(f, 'contact.mailingList.unsubscribed', 'fake-product'),
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await send(
            payload(f, 'contact.mailingList.subscribed', 'fake-product'),
          )
        ).status,
      ).toBe(200);
      expect((await send(payload(f, 'contact.unsubscribed'))).status).toBe(200);
      expect(await row(f)).toEqual(blocked);
    });

    it('a delete webhook during account cleanup preserves pending deletion and due marker', async () => {
      const f = await fixture();
      await db.user.delete({ where: { id: f.id } });
      const pending = await row(f);
      expect(pending).toMatchObject({
        needsDeletion: true,
        productUpdates: false,
        tradingTips: false,
      });
      expect((await send(payload(f, 'contact.deleted'))).status).toBe(200);
      expect(await row(f)).toEqual(pending);
    });

    it('concurrent different list revocations converge without losing either choice', async () => {
      const f = await fixture();
      const bodies = [
        payload(f, 'contact.mailingList.unsubscribed', 'fake-product'),
        payload(f, 'contact.mailingList.unsubscribed', 'fake-tips'),
      ];
      const results = await Promise.all(bodies.map((body) => send(body)));
      for (let i = 0; i < results.length; i++) {
        if (results[i].status === 503)
          expect((await send(bodies[i], { id: results[i].id })).status).toBe(
            200,
          );
        else expect(results[i].status).toBe(200);
      }
      expect(await row(f)).toMatchObject({
        productUpdates: false,
        tradingTips: false,
        revision: 3,
      });
      expect(
        await db.marketingWebhookReceipt.count({
          where: { eventIdDigest: { in: results.map((r) => digest(r.id)) } },
        }),
      ).toBe(2);
    });
  },
);
