import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { Prisma, PrismaClient } from '../../prisma/generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TagLibraryService } from './tag-library.service';
import { JournalService } from '../journal/journal.service';

const dbUrl = process.env.TAG_TEST_DB_URL ?? '';
const redisPort = Number(process.env.TAG_TEST_REDIS_PORT);
const integration =
  process.env.TAG_INTEGRATION === '1' &&
  /^postgresql:\/\/scrum87:[^@]+@127\.0\.0\.1:\d+\/scrum87$/.test(dbUrl) &&
  redisPort > 1024 &&
  redisPort < 65536
    ? describe
    : describe.skip;

integration('Phase 4 actual Postgres and Redis', () => {
  jest.setTimeout(30000);
  const db = new PrismaClient({
    adapter: new PrismaPg({
      connectionString: dbUrl || 'postgresql://invalid@127.0.0.1:1/invalid',
    }),
  });
  let service: TagLibraryService;
  let journalService: JournalService;
  let redis: Redis;
  let u: string;
  let v: string;
  let t: string;
  const key = () => 'tag-library:' + u;
  const fixtureUsers: string[] = [];
  const makeUser = async () => {
    const row = await db.user.create({
      data: {
        email: 'scrum87-' + randomUUID() + '@example.invalid',
        password: 'synthetic-only',
        fname: 'Synthetic',
        lname: 'Tag QA',
        language: 'en',
        accountCurrency: 'USD',
        role: 'trader',
        tags: [],
        rules: {},
      },
    });
    fixtureUsers.push(row.id);
    return row.id;
  };
  const makeTrade = async (userId: string, tags: string[] = []) =>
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
        status: 'open',
        tags,
        plainText: 'Synthetic note',
      },
    });
  beforeAll(async () => {
    service = new TagLibraryService(
      db as unknown as PrismaService,
      new ConfigService({ REDIS_HOST: '127.0.0.1', REDIS_PORT: redisPort }),
    );
    journalService = new JournalService(
      db as unknown as PrismaService,
      service,
    );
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
    t = (await makeTrade(u, ['legacy'])).id;
  });
  afterAll(async () => {
    if (redis) {
      for (const id of fixtureUsers) await redis.del('tag-library:' + id);
      redis.disconnect();
    }
    if (fixtureUsers.length)
      await db.user.deleteMany({ where: { id: { in: fixtureUsers } } });
    service?.onModuleDestroy();
    await db.$disconnect();
  });

  it('atomically merges concurrent additions and removals and rejects cross-owner/limits, preserving legacy saves', async () => {
    await Promise.all([
      service.updateTrade(u, t, ['emotion:calm'], ['legacy']),
      service.updateTrade(u, t, ['rule:followed'], []),
    ]);
    const cur = await db.trade.findUniqueOrThrow({ where: { id: t } });
    expect(cur.tags.sort()).toEqual(['emotion:calm', 'rule:followed']);
    await journalService.updateByUser(t, u, {
      tradeId: t,
      plainText: 'Legacy note updated',
      tags: ['legacy'],
    });
    const oldSave = await db.trade.findUniqueOrThrow({ where: { id: t } });
    expect(oldSave.tags.sort()).toEqual(['emotion:calm', 'rule:followed']);
    expect(oldSave.plainText).toBe('Legacy note updated');
    await expect(
      service.updateTrade(v, t, ['wrong-owner'], []),
    ).rejects.toThrow('Trade not found');
    await expect(
      service.updateTrade(
        u,
        t,
        Array.from({ length: 19 }, (_, i) => 't' + i),
        [],
      ),
    ).rejects.toThrow('at most 20');
    expect(
      (await db.trade.findUniqueOrThrow({ where: { id: t } })).tags.sort(),
    ).toEqual(['emotion:calm', 'rule:followed']);
  });

  it('replays concurrent stable drafts, including an uncoordinated older writer winning between lookup and insert', async () => {
    const dto = {
      userId: u,
      clientRequestId: 'shared-draft',
      title: 'Synthetic',
      symbol: 'EURUSD',
      plainText: 'Newer note',
      tags: ['draft-tag'],
      isPinned: false,
      isArchived: false,
    };
    // Two current server requests serialize via the per-account lock.
    const results = await Promise.all([
      journalService.create(dto),
      journalService.create(dto),
    ]);
    expect(results[0].id).toBe(results[1].id);
    expect(
      await db.journal.count({
        where: { userId: u, clientRequestId: dto.clientRequestId },
      }),
    ).toBe(1);

    const rollingDto = { ...dto, clientRequestId: 'rolling-draft' };
    const mutate = service.mutate.bind(service);
    // Exercise real Postgres P2002, not a mocked error. The injected older
    // writer is a separate autocommit connection, bypassing the new lock.
    const spy = jest
      .spyOn(service, 'mutate')
      .mockImplementationOnce((userId, candidates, write) =>
        mutate(userId, candidates, (tx) => {
          const delegates = tx.journal;
          const client = new Proxy(tx, {
            get(target, property) {
              if (property !== 'journal') return Reflect.get(target, property);
              return new Proxy(delegates, {
                get(delegate, method) {
                  if (method !== 'create') return Reflect.get(delegate, method);
                  return async (args: Prisma.journalCreateArgs) => {
                    await db.journal.create({
                      data: {
                        ...rollingDto,
                        plainText: 'Winner note',
                        tags: [],
                      },
                    });
                    return delegate.create(args);
                  };
                },
              });
            },
          });
          return write(client);
        }),
      );
    try {
      const replay = await journalService.create(rollingDto);
      expect(replay).toMatchObject({
        clientRequestReplayed: true,
        plainText: 'Winner note',
        tags: [],
      });
      expect(
        await db.journal.count({
          where: { userId: u, clientRequestId: rollingDto.clientRequestId },
        }),
      ).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('shares actual tags, restarts TTL on first use, not reuse/removal or reinserting an unexpired stale suggestion', async () => {
    expect((await service.get(u)).yourTags).toEqual(['legacy']);
    await redis.expire(key(), 120);
    await service.updateTrade(u, t, ['emotion:fomo'], []);
    expect(await redis.ttl(key())).toBeGreaterThan(172000);
    expect((await service.get(u)).yourTags).toContain('emotion:fomo');
    await redis.expire(key(), 120);
    const journal = await journalService.create({
      userId: u,
      title: 'Synthetic',
      symbol: 'EURUSD',
      tags: ['emotion:fomo'],
      plainText: 'A',
    } as never);
    expect(await redis.ttl(key())).toBeLessThanOrEqual(120);
    await service.updateTrade(u, t, [], ['emotion:fomo']);
    await journalService.updateByUser(journal.id, u, { tags: [] });
    expect((await service.get(u)).yourTags).toContain('emotion:fomo');
    await service.updateTrade(u, t, ['emotion:fomo'], []);
    expect(await redis.ttl(key())).toBeLessThanOrEqual(120);
    await journalService.updateByUser(journal.id, u, {
      tags: ['journal-only'],
    });
    expect((await service.get(u)).yourTags).toContain('journal-only');
    expect(await redis.ttl(key())).toBeGreaterThan(172000);
    expect((await service.get(v)).yourTags).toEqual([]);
  });

  it('never treats a tag outside the capped library as new, orders by use then recency, and removes stale tags once cache expires', async () => {
    const rows = Array.from({ length: 11 }, (_, i) => ({
      userId: u,
      symbol: 'EURUSD',
      title: 'synthetic',
      plainText: '',
      tags: Array.from({ length: 20 }, (_, j) => 'tag-' + i + '-' + j),
      createdAt: new Date(2020, 0, i + 1),
      updatedAt: new Date(2020, 0, i + 1),
    }));
    await db.journal.createMany({ data: rows });
    const list = (await service.get(u)).yourTags;
    expect(list).toHaveLength(200);
    const hidden = rows
      .flatMap((r) => r.tags)
      .find((tag) => !list.includes(tag))!;
    await redis.expire(key(), 120);
    await service.updateTrade(u, t, [hidden], []);
    expect(await redis.ttl(key())).toBeLessThanOrEqual(120);
    await service.updateTrade(u, t, [], ['legacy']);
    expect((await service.get(u)).yourTags).toContain('legacy');
    await redis.del(key());
    expect((await service.get(u)).yourTags).not.toContain('legacy');
  });

  it('finds mixed case custom and ordinary tags by their display label without opening the picker, scoped to the owner', async () => {
    await db.trade.update({
      where: { id: t },
      data: { tags: ['emotion:custom:Hopeful'] },
    });
    await db.journal.create({
      data: { userId: u, symbol: 'EURUSD', tags: ['Trending'], plainText: '' },
    });
    await db.journal.create({
      data: {
        userId: v,
        symbol: 'EURUSD',
        tags: ['emotion:custom:Hopeful', 'Trending'],
        plainText: '',
      },
    });
    expect(
      (await service.searchSpellings(u, ['HOPEFUL', 'trending'])).sort(),
    ).toEqual(['Trending', 'emotion:custom:Hopeful']);
    const searched = await journalService.search({
      userId: u,
      query: 'hopeful',
    });
    expect(searched.map((row) => row.id)).toEqual([t]);
  });

  it('rebuilds a stale Redis revision after a write made without Redis and clears the account key', async () => {
    await service.get(u);
    const fallback = new TagLibraryService(
      db as unknown as PrismaService,
      new ConfigService({}),
    );
    try {
      await fallback.updateTrade(u, t, ['offline-new'], []);
      expect((await fallback.get(u)).yourTags).toContain('offline-new');
      expect((await service.get(u)).yourTags).toContain('offline-new');
      await db.user.delete({ where: { id: u } });
      await service.deleteAccount(u);
      expect(await redis.exists(key())).toBe(0);
      await expect(service.get(u)).rejects.toThrow('User not found');
    } finally {
      fallback.onModuleDestroy();
    }
  });
});
