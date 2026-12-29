import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { PrismaClient } from '../../prisma/generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TagLibraryService } from '../tags/tag-library.service';
import { JournalService } from '../journal/journal.service';
import { prepareTradeDeletion } from '../attachments/keep-trade-note';
import { TRADE_JOURNAL_COUNT } from '../attachments/attachment-projections';
import {
  TradeReflectionService,
  validatedReflection,
} from './trade-reflection.service';

const dbUrl = process.env.REFLECTION_TEST_DB_URL ?? '';
const redisPort = Number(process.env.REFLECTION_TEST_REDIS_PORT);
const integration =
  process.env.REFLECTION_INTEGRATION === '1' &&
  /^postgresql:\/\/scrum88:[^@]+@127\.0\.0\.1:\d+\/scrum88$/.test(dbUrl) &&
  redisPort > 1024 &&
  redisPort < 65536
    ? describe
    : describe.skip;

const rich = (value: string) =>
  JSON.stringify({
    root: {
      type: 'root',
      version: 1,
      children: [
        {
          type: 'paragraph',
          version: 1,
          children: [
            {
              type: 'text',
              version: 1,
              text: value,
              detail: 0,
              format: 0,
              mode: 'normal',
              style: '',
            },
          ],
          direction: null,
          format: '',
          indent: 0,
        },
      ],
      direction: null,
      format: '',
      indent: 0,
    },
  });
const note = (value: string, baseReflectedAt: string | null = null) => ({
  reflection: rich(value),
  reflectionPlainText: value,
  baseReflectedAt,
});
const request = () => ({ clientRequestId: randomUUID() });

describe('reflection editor validation', () => {
  it('accepts supported rich text and normalizes blank text', () => {
    expect(validatedReflection(rich('A'), 'A')).toEqual({
      reflection: rich('A'),
      reflectionPlainText: 'A',
    });
    expect(validatedReflection(rich(' '), ' ')).toEqual({
      reflection: null,
      reflectionPlainText: null,
    });
  });
  it('matches Lexical paragraph/list block separation and rejects mismatched searchable text', () => {
    const inline = (text: string) => ({ type: 'text', version: 1, text });
    const state = JSON.stringify({
      root: {
        type: 'root',
        version: 1,
        children: [
          { type: 'paragraph', version: 1, children: [inline('Plan')] },
          {
            type: 'list',
            version: 1,
            listType: 'bullet',
            start: 1,
            tag: 'ul',
            children: [
              {
                type: 'listitem',
                version: 1,
                value: 1,
                children: [inline('First')],
              },
              {
                type: 'listitem',
                version: 1,
                value: 1,
                children: [inline('Second')],
              },
            ],
          },
        ],
      },
    });
    expect(
      validatedReflection(state, 'Plan\n\nFirst\n\nSecond').reflectionPlainText,
    ).toBe('Plan\n\nFirst\n\nSecond');
    expect(() => validatedReflection(state, 'unrelated text')).toThrow();
    expect(() => validatedReflection(state, '')).toThrow();
  });
  it.each([
    'bad',
    '{"root":{"type":"root","version":1,"children":[{"type":"table","version":1,"children":[]}]}}',
    '{"root":{"type":"root","version":1,"children":[null]}}',
  ])('rejects malformed/table content %s', (state) => {
    expect(() => validatedReflection(state, 'A')).toThrow();
  });
});

integration('SCRUM-88 actual PostgreSQL / Redis', () => {
  jest.setTimeout(30000);
  const db = new PrismaClient({
    adapter: new PrismaPg({
      connectionString: dbUrl || 'postgresql://invalid@127.0.0.1:1/invalid',
    }),
  });
  let tags: TagLibraryService;
  let service: TradeReflectionService;
  let journals: JournalService;
  let redis: Redis;
  let u: string;
  let v: string;
  const users: string[] = [];
  const makeUser = async () => {
    const row = await db.user.create({
      data: {
        email: 'scrum88-' + randomUUID() + '@example.invalid',
        password: 'synthetic-only',
        fname: 'Synthetic',
        lname: 'Reflection QA',
        language: 'en',
        accountCurrency: 'USD',
        role: 'trader',
        tags: [],
        rules: {},
      },
    });
    users.push(row.id);
    return row.id;
  };
  const makeTrade = (
    userId: string,
    status = 'closed',
    closedAt: Date | null = new Date(),
    plainText: string | null = 'Entry note',
  ) =>
    db.trade.create({
      data: {
        userId,
        symbol: 'EURUSD',
        entry: 1.1,
        lot: 0.02,
        pips: 20,
        execution: 'buy',
        accountCurrency: 'USD',
        exchangeRate: 1,
        rr: 2,
        risk: 10,
        reward: 20,
        stopLoss: { value: 1.09, pips: 10 },
        takeProfit: { value: 1.12, pips: 20 },
        status,
        closedAt,
        tags: ['legacy'],
        plainText,
        editorState: plainText ? rich(plainText) : null,
        pnl: null,
      },
    });
  beforeAll(async () => {
    tags = new TagLibraryService(
      db as unknown as PrismaService,
      new ConfigService({ REDIS_HOST: '127.0.0.1', REDIS_PORT: redisPort }),
    );
    service = new TradeReflectionService(db as unknown as PrismaService, tags);
    journals = new JournalService(db as unknown as PrismaService, tags);
    redis = new Redis({
      host: '127.0.0.1',
      port: redisPort,
      maxRetriesPerRequest: 0,
    });
    await redis.ping();
  });
  beforeEach(async () => {
    u = await makeUser();
    v = await makeUser();
  });
  afterAll(async () => {
    if (redis) {
      for (const id of users) await redis.del('tag-library:' + id);
      redis.disconnect();
    }
    if (users.length)
      await db.user.deleteMany({ where: { id: { in: users } } });
    tags?.onModuleDestroy();
    await db.$disconnect();
  });
  it('preserves entry data, merges concurrent History tags and rejects stale replay or reused key mutation', async () => {
    const t = await makeTrade(u);
    const a = {
      ...request(),
      ...note('First'),
      addTags: ['emotion:calm'],
      removeTags: ['legacy'],
    };
    const [saved] = await Promise.all([
      service.save(u, t.id, a),
      tags.updateTrade(u, t.id, ['rule:followed'], []),
    ]);
    expect(saved.reflectedAt).not.toBeNull();
    const after = await db.trade.findUniqueOrThrow({ where: { id: t.id } });
    expect(after.tags.sort()).toEqual(['emotion:calm', 'rule:followed']);
    expect(after.plainText).toBe(t.plainText);
    expect(after.editorState).toBe(t.editorState);
    expect(after.pnl).toBe(t.pnl);
    expect(after.risk).toBe(t.risk);
    const b = await service.save(u, t.id, {
      ...request(),
      ...note('Second', saved.reflectedAt!.toISOString()),
      removeTags: ['emotion:calm'],
    });
    const replay = await service.save(u, t.id, a);
    expect(replay).toMatchObject({
      replayed: true,
      reflectionPlainText: 'Second',
      tags: ['rule:followed'],
      reflectedAt: b.reflectedAt,
    });
    await expect(
      service.save(u, t.id, { ...a, ...note('Different') }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      service.save(u, t.id, {
        ...request(),
        ...note('Stale', saved.reflectedAt!.toISOString()),
      }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(service.save(v, t.id, a)).rejects.toMatchObject({
      status: 404,
    });
    expect((await tags.get(u)).yourTags).toContain('emotion:calm');
  });
  it('distinguishes no-op, tag-only, note-only and explicit clear; rejects nonclosed and invalid atomically', async () => {
    const t = await makeTrade(u, 'closed', new Date(), null);
    const skip = await service.save(u, t.id, request());
    expect(skip).toMatchObject({
      changed: false,
      reflectedAt: null,
      tags: ['legacy'],
    });
    const blank = await service.save(u, t.id, { ...request(), ...note(' ') });
    expect(blank).toMatchObject({ changed: false, reflectedAt: null });
    await expect(
      service.save(u, t.id, {
        ...request(),
        ...note('No'),
        addTags: ['emotion:bogus'],
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(
      await db.trade.findUniqueOrThrow({ where: { id: t.id } }),
    ).toMatchObject({ reflection: null, reflectedAt: null, tags: ['legacy'] });
    const tagged = await service.save(u, t.id, {
      ...request(),
      addTags: ['emotion:calm'],
    });
    expect(tagged).toMatchObject({
      changed: true,
      reflection: null,
      tags: ['legacy', 'emotion:calm'],
    });
    expect(tagged.reflectedAt).not.toBeNull();
    const first = await service.save(u, t.id, {
      ...request(),
      ...note('Note only', tagged.reflectedAt!.toISOString()),
    });
    expect(first.reflectionPlainText).toBe('Note only');
    const cleared = await service.save(u, t.id, {
      ...request(),
      reflection: null,
      reflectionPlainText: null,
      baseReflectedAt: first.reflectedAt!.toISOString(),
    });
    expect(cleared).toMatchObject({
      changed: true,
      reflection: null,
      reflectionPlainText: null,
      tags: ['legacy', 'emotion:calm'],
    });
    expect(cleared.reflectedAt).not.toBeNull();
    const open = await makeTrade(u, 'open', null);
    await expect(
      service.save(u, open.id, { ...request(), addTags: ['rule:followed'] }),
    ).rejects.toMatchObject({ status: 409 });
  });
  it('does not retain empty no-op UUIDs but protects explicit redundant deltas from delayed replay', async () => {
    const t = await makeTrade(u, 'closed', new Date(), null);
    await Promise.all(
      Array.from({ length: 10 }, () => service.save(u, t.id, request())),
    );
    await service.save(u, t.id, { ...request(), ...note(' ') });
    expect(
      await db.tradeReflectionReceipt.count({ where: { tradeId: t.id } }),
    ).toBe(0);
    expect(
      (await db.trade.findUniqueOrThrow({ where: { id: t.id } })).reflectedAt,
    ).toBeNull();
    const original = await service.save(u, t.id, {
      ...request(),
      ...note('Review'),
      addTags: ['emotion:calm'],
    });
    await service.save(u, t.id, {
      ...request(),
      ...note('Review', original.reflectedAt!.toISOString()),
    });
    expect(
      await db.tradeReflectionReceipt.count({ where: { tradeId: t.id } }),
    ).toBe(1);
    const redundant = { ...request(), addTags: ['emotion:calm'] };
    expect(await service.save(u, t.id, redundant)).toMatchObject({
      changed: false,
    });
    expect(
      await db.tradeReflectionReceipt.count({ where: { tradeId: t.id } }),
    ).toBe(2);
    await tags.updateTrade(u, t.id, [], ['emotion:calm']);
    expect(await service.save(u, t.id, redundant)).toMatchObject({
      changed: false,
      replayed: true,
      tags: ['legacy'],
    });
    expect(
      (await db.trade.findUniqueOrThrow({ where: { id: t.id } })).tags,
    ).toEqual(['legacy']);
  });
  it('filters and counts exactly 20 days with stable ties, excludes future/open/missing close, recognizes older closed', async () => {
    const now = new Date('2026-12-27T00:00:00Z');
    const boundary = new Date(now.getTime() - 20 * 86400000);
    const a = await makeTrade(u, 'closed', boundary);
    const b = await makeTrade(u, 'close', new Date(now.getTime() - 1000));
    const c = await makeTrade(u, 'reached_sl', new Date(now.getTime() - 1000));
    const done = await makeTrade(u, 'reached_tp', now);
    await service.save(u, done.id, { ...request(), addTags: ['emotion:calm'] });
    await makeTrade(u, 'closed', new Date(boundary.getTime() - 1));
    await makeTrade(u, 'open', now);
    await makeTrade(u, 'closed', new Date(now.getTime() + 1));
    await makeTrade(u, 'closed', null);
    await makeTrade(v, 'closed', now);
    expect(await service.needsReflection(u, { limit: 1 }, now)).toMatchObject({
      total: 3,
      hasClosedTrades: true,
      items: [{ id: [b.id, c.id].sort().reverse()[0] }],
    });
    const rest = await service.needsReflection(u, { offset: 1, limit: 5 }, now);
    expect(rest.items.map(({ id }) => id)).toEqual([
      [b.id, c.id].sort()[0],
      a.id,
    ]);
    const never = await makeUser();
    await makeTrade(never, 'open', null);
    expect(await service.needsReflection(never, {}, now)).toEqual({
      items: [],
      total: 0,
      hasClosedTrades: false,
    });
    const older = await makeUser();
    await makeTrade(older, 'closed', new Date(boundary.getTime() - 1));
    expect(await service.needsReflection(older, {}, now)).toEqual({
      items: [],
      total: 0,
      hasClosedTrades: true,
    });
  });
  it('keeps imported trades out of the feed for builds without the imported-trade contract (review)', async () => {
    const now = new Date('2026-12-27T00:00:00Z');
    const owner = await makeUser();
    const imported = await makeTrade(owner, 'closed_in_profit', now);
    await db.trade.update({
      where: { id: imported.id },
      data: { source: 'file_import' },
    });
    expect(await service.needsReflection(owner, {}, now)).toEqual({
      items: [],
      total: 0,
      hasClosedTrades: false,
    });
    const current = await service.needsReflection(owner, {}, now, {
      includeImported: true,
    });
    expect(current).toMatchObject({ total: 1, hasClosedTrades: true });
    expect(current.items.map(({ id }) => id)).toEqual([imported.id]);
  });
  it('projects reflection-only trades, protects old deletion and keeps structured text and attachment ownership', async () => {
    const t = await makeTrade(u, 'closed', new Date(), null);
    await service.save(u, t.id, {
      ...request(),
      ...note('Unique reflection searchable'),
      addTags: ['rule:followed'],
    });
    expect(await journals.findByUserId(u)).toMatchObject([
      { id: t.id, reflectionPlainText: 'Unique reflection searchable' },
    ]);
    expect(await journals.findOneByUser(t.id, u)).toMatchObject({
      reflectionPlainText: 'Unique reflection searchable',
    });
    expect(
      await journals.search({ userId: u, query: 'Unique reflection' }),
    ).toMatchObject([
      { id: t.id, reflectionPlainText: 'Unique reflection searchable' },
    ]);
    const attachment = await db.journalAttachment.create({
      data: {
        id: randomUUID(),
        userId: u,
        tradeId: t.id,
        objectKey: 'synthetic-photo-' + randomUUID(),
        uploadKey: 'synthetic-upload-' + randomUUID(),
        filename: 'test.jpg',
        contentType: 'image/jpeg',
        byteSize: 12,
        status: 'ready',
        uploadExpiresAt: new Date(),
        verifiedAt: new Date(),
      },
    });
    const snapshot = await db.trade.findUniqueOrThrow({
      where: { id: t.id },
      include: TRADE_JOURNAL_COUNT,
    });
    await expect(
      db.$transaction((tx) => prepareTradeDeletion(tx, snapshot)),
    ).rejects.toMatchObject({ status: 409 });
    await db.user.update({ where: { id: u }, data: { language: 'fr-CA' } });
    const kept = await db.$transaction(async (tx) => {
      const id = await prepareTradeDeletion(tx, snapshot, 'keep_note');
      await tx.trade.delete({ where: { id: t.id } });
      return id!;
    });
    const saved = await db.journal.findUniqueOrThrow({ where: { id: kept } });
    expect(saved.plainText).toContain(
      'Réflexion\n\nUnique reflection searchable',
    );
    expect(saved.tags).toEqual(['legacy', 'rule:followed']);
    expect(
      await db.journalAttachment.findUniqueOrThrow({
        where: { id: attachment.id },
      }),
    ).toMatchObject({
      journalId: kept,
      tradeId: null,
      objectKey: attachment.objectKey,
    });
    expect(saved.editorState).not.toContain('"type":"heading"');
    expect(
      await db.tradeReflectionReceipt.count({ where: { tradeId: t.id } }),
    ).toBe(0);
    await expect(service.save(u, t.id, request())).rejects.toMatchObject({
      status: 404,
    });
  });
});
