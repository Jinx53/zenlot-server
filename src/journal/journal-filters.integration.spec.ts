import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { PrismaClient } from '../../prisma/generated/prisma/client';
import { prepareTradeDeletion } from '../attachments/keep-trade-note';
import { TRADE_JOURNAL_COUNT } from '../attachments/attachment-projections';
import { AuthGuard } from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import { PrismaService } from '../prisma/prisma.service';
import { JournalController } from './journal.controller';
import { JournalService } from './journal.service';

const dbUrl = process.env.JOURNAL_FILTER_TEST_DB_URL ?? '';
// Integration mutations are only allowed against an explicitly disposable DB.
const integration =
  process.env.JOURNAL_FILTER_INTEGRATION === '1' &&
  /^postgresql:\/\/scrum29:[^@]+@127\.0\.0\.1:\d+\/scrum29$/.test(dbUrl)
    ? describe
    : describe.skip;

integration('Journal filters and favorites (HTTP / PostgreSQL)', () => {
  const db = new PrismaClient({
    adapter: new PrismaPg({
      connectionString: dbUrl || 'postgresql://invalid@127.0.0.1:1/invalid',
    }),
  });
  const service = new JournalService(db as unknown as PrismaService);
  const users: string[] = [];
  let owner: string;
  let other: string;
  const date = (value: string) => new Date(value);

  const makeUser = async () => {
    const row = await db.user.create({
      data: {
        email: 'scrum29-' + randomUUID() + '@example.invalid',
        password: 'synthetic-only',
        fname: 'Synthetic',
        lname: 'Journal QA',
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
    status: string,
    execution: string,
    pnl: number | null,
    createdAt: Date,
    plainText: string | null = 'review',
  ) =>
    db.trade.create({
      data: {
        userId,
        symbol: 'EURUSD',
        entry: 1.1,
        lot: 0.02,
        pips: 20,
        execution,
        accountCurrency: 'USD',
        exchangeRate: 1,
        rr: 2,
        risk: 10,
        reward: 20,
        stopLoss: { value: 1.09, pips: 10 },
        takeProfit: { value: 1.12, pips: 20 },
        status,
        pnl,
        tags: ['review'],
        plainText,
        createdAt,
      },
    });
  const makeJournal = (
    userId: string,
    createdAt: Date,
    tradeId: string | null = null,
  ) =>
    db.journal.create({
      data: {
        userId,
        createdAt,
        tradeId,
        symbol: 'EURUSD',
        title: 'Trade review',
        plainText: 'review',
        tags: ['review'],
      },
    });

  beforeEach(async () => {
    owner = await makeUser();
    other = await makeUser();
  });
  afterEach(async () => {
    if (users.length)
      await db.user.deleteMany({ where: { id: { in: users.splice(0) } } });
  });
  afterAll(async () => {
    await db.$disconnect();
  });

  it('intersects both sources with status/outcome/direction/favorites, local day instants, search and deterministic sort', async () => {
    const start = date('2026-12-10T05:00:00.000Z');
    const last = date('2026-12-11T04:59:59.999Z');
    const end = date('2026-12-11T05:00:00.000Z');
    const win = await makeTrade(owner, 'reached_tp', 'buy', 25, start);
    const loss = await makeTrade(owner, 'closed_in_loss', 'sell', -25, last);
    const zero = await makeTrade(owner, 'closed', 'buy', 0, last);
    const noResult = await makeTrade(owner, 'close', 'buy', null, last);
    const pending = await makeTrade(owner, 'pending', 'sell', null, last);
    const open = await makeTrade(owner, 'open', 'buy', 99, last);
    const outside = await makeTrade(owner, 'closed_in_profit', 'buy', 99, end);
    const linked = await makeJournal(owner, start, win.id);
    const standalone = await makeJournal(owner, last);
    await makeTrade(other, 'reached_tp', 'buy', 500, start);
    await makeJournal(other, start);
    await service.setFavoriteByUser(win.id, owner, true);
    await service.setFavoriteByUser(linked.id, owner, true);
    await service.setFavoriteByUser(standalone.id, owner, true);
    await service.setFavoriteByUser(outside.id, owner, true);

    const filter = {
      userId: owner,
      start: start.toISOString(),
      endExclusive: end.toISOString(),
    };
    const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
    const ties = [win.id, linked.id].sort();
    const combined = await service.search({
      ...filter,
      tradeStatus: 'closed',
      outcome: 'win',
      direction: 'buy',
      isFavorite: true,
      query: 'review',
      sort: 'oldest',
    });
    expect(ids(combined)).toEqual(ties);
    expect(
      combined.every(
        (row) => row.isFavorite === true && row.trade?.status === 'reached_tp',
      ),
    ).toBe(true);
    const closed = await service.search({ ...filter, tradeStatus: 'closed' });
    expect(new Set(ids(closed))).toEqual(
      new Set([win.id, linked.id, loss.id, zero.id, noResult.id]),
    );
    expect(ids(await service.search({ ...filter, outcome: 'loss' }))).toEqual([
      loss.id,
    ]);
    expect(
      new Set(ids(await service.search({ ...filter, tradeStatus: 'open' }))),
    ).toEqual(new Set([open.id, pending.id]));
    expect(
      await service.search({ ...filter, tradeStatus: 'open', outcome: 'win' }),
    ).toEqual([]);
    expect(
      ids(
        await service.search({
          ...filter,
          tradeStatus: 'open',
          direction: 'sell',
        }),
      ),
    ).toEqual([pending.id]);
    const favorites = await service.search({
      ...filter,
      isFavorite: true,
      sort: 'newest',
    });
    expect(ids(favorites)).toEqual([standalone.id, ...ties]);
    const all = await service.findByUserId(owner);
    expect(all.find((row) => row.id === win.id)).toMatchObject({
      isFavorite: true,
      trade: { status: 'reached_tp', execution: 'buy', pnl: 25 },
    });
    expect(all.find((row) => row.id === standalone.id)).toMatchObject({
      isFavorite: true,
      trade: null,
    });
    expect(
      ids(
        await service.search({
          userId: owner,
          start: '2026-12-10',
          end: '2026-12-10',
        }),
      ),
    ).toEqual(ties);
    expect(await service.search({ ...filter, isPinned: true })).toEqual([]);
    await db.journal.update({
      where: { id: standalone.id },
      data: { isPinned: true, isArchived: true },
    });
    expect(
      ids(
        await service.search({ ...filter, isPinned: true, isFavorite: true }),
      ),
    ).toEqual([standalone.id]);
    expect(
      ids(
        await service.search({ ...filter, isArchived: true, isFavorite: true }),
      ),
    ).toEqual([standalone.id]);
  });

  it('excludes nonfinite persisted PnL from win/loss without capping valid values', async () => {
    const when = date('2026-12-10T05:00:00.000Z');
    const win = await makeTrade(owner, 'reached_tp', 'buy', 1e100, when);
    const loss = await makeTrade(owner, 'reached_sl', 'buy', -1e100, when);
    const nan = await makeTrade(owner, 'closed', 'buy', null, when);
    const positive = await makeTrade(owner, 'closed', 'buy', null, when);
    const negative = await makeTrade(owner, 'closed', 'buy', null, when);
    await db.$executeRaw`UPDATE "trade" SET pnl = 'NaN'::double precision WHERE id = ${nan.id}`;
    await db.$executeRaw`UPDATE "trade" SET pnl = 'Infinity'::double precision WHERE id = ${positive.id}`;
    await db.$executeRaw`UPDATE "trade" SET pnl = '-Infinity'::double precision WHERE id = ${negative.id}`;
    expect(
      (await service.search({ userId: owner, outcome: 'win' })).map(
        (row) => row.id,
      ),
    ).toEqual([win.id]);
    expect(
      (await service.search({ userId: owner, outcome: 'loss' })).map(
        (row) => row.id,
      ),
    ).toEqual([loss.id]);
  });

  it('keeps favorite writes isolated from note revisions, financial fields, and other owners; carries synthetic favorite into Keep note', async () => {
    const when = date('2026-12-10T05:00:00.000Z');
    const trade = await makeTrade(owner, 'closed_in_profit', 'buy', 15, when);
    const bare = await makeTrade(owner, 'open', 'buy', null, when, null);
    const entry = await makeJournal(owner, when, trade.id);
    const before = await db.journal.findUniqueOrThrow({
      where: { id: entry.id },
    });
    await expect(
      service.setFavoriteByUser(entry.id, other, true),
    ).rejects.toThrow('Journal not found');
    await expect(
      service.setFavoriteByUser(trade.id, other, true),
    ).rejects.toThrow('Journal not found');
    await expect(
      service.setFavoriteByUser(bare.id, owner, true),
    ).rejects.toThrow('Journal not found');
    await service.setFavoriteByUser(entry.id, owner, true);
    await service.setFavoriteByUser(trade.id, owner, true);
    expect(
      await db.journal.findUniqueOrThrow({ where: { id: entry.id } }),
    ).toEqual({ ...before, isFavorite: true });
    expect(
      await db.trade.findUniqueOrThrow({ where: { id: trade.id } }),
    ).toEqual({ ...trade, journalIsFavorite: true });
    expect(await service.findOneByUser(entry.id, owner)).toMatchObject({
      isFavorite: true,
    });
    expect(await service.findOneByUser(trade.id, owner)).toMatchObject({
      isFavorite: true,
    });
    await service.setFavoriteByUser(entry.id, owner, false);
    expect(
      await db.journal.findUniqueOrThrow({ where: { id: entry.id } }),
    ).toEqual(before);
    const keptId = await db.$transaction(async (tx) => {
      const snapshot = await tx.trade.findUniqueOrThrow({
        where: { id: trade.id },
        include: TRADE_JOURNAL_COUNT,
      });
      const kept = await prepareTradeDeletion(tx, snapshot, 'keep_note');
      await tx.trade.delete({ where: { id: trade.id } });
      return kept!;
    });
    expect(await service.findOneByUser(keptId, owner)).toMatchObject({
      isFavorite: true,
      tradeId: null,
    });
    expect(await service.findOneByUser(entry.id, owner)).toMatchObject({
      isFavorite: false,
      tradeId: null,
    });
  });

  it('preserves concurrent revision-checked journal content edits and explicit favorite writes', async () => {
    const entry = await makeJournal(owner, new Date());
    const [favorite] = await Promise.all([
      service.setFavoriteByUser(entry.id, owner, true),
      service.updateByUser(entry.id, owner, {
        plainText: 'concurrent content edit',
        baseUpdatedAt: entry.updatedAt.toISOString(),
      }),
    ]);
    expect(favorite).toEqual({ id: entry.id, isFavorite: true });
    const saved = await db.journal.findUniqueOrThrow({
      where: { id: entry.id },
    });
    expect(saved).toMatchObject({
      isFavorite: true,
      plainText: 'concurrent content edit',
    });
    expect(saved.updatedAt.getTime()).toBeGreaterThan(
      entry.updatedAt.getTime(),
    );
  });

  it('enforces HTTP auth, ownership, strict favorite boolean, query enum and exclusive day invariants under the real global ValidationPipe', async () => {
    const entry = await makeJournal(owner, new Date());
    const otherEntry = await makeJournal(other, new Date());
    const module = await Test.createTestingModule({
      controllers: [JournalController],
      providers: [
        { provide: JournalService, useValue: service },
        { provide: ConfigService, useValue: new ConfigService({}) },
      ],
    }).compile();
    const app = module.createNestApplication();
    const auth = {
      verifyToken: (token: string) =>
        Promise.resolve(
          token === 'owner-fixture'
            ? { id: owner, role: 'trader' }
            : token === 'other-fixture'
              ? { id: other, role: 'trader' }
              : null,
        ),
    } as unknown as AuthService;
    app.useGlobalGuards(new AuthGuard(auth, new Reflector()));
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    try {
      await app.init();
      const server = app.getHttpServer() as Parameters<typeof request>[0];
      const put = (id: string) =>
        request(server)
          .put(`/journal/${id}/favorite`)
          .set('accessToken', 'owner-fixture');
      const search = (params: string) =>
        request(server)
          .get(`/journal/search?${params}`)
          .set('accessToken', 'owner-fixture');
      await request(server)
        .put(`/journal/${entry.id}/favorite`)
        .send({ isFavorite: true })
        .expect(401);
      await put(otherEntry.id).send({ isFavorite: true }).expect(404);
      for (const invalid of [
        {},
        { isFavorite: 'false' },
        { isFavorite: 'true' },
        { isFavorite: 1 },
        { isFavorite: null },
        { isFavorite: [true] },
        { isFavorite: false, userId: other },
      ])
        await put(entry.id).send(invalid).expect(400);
      await put(entry.id)
        .send({ isFavorite: true })
        .expect(200, { id: entry.id, isFavorite: true });
      await search(`userId=${other}&isFavorite=true`)
        .expect(200)
        .expect(({ body }) => {
          expect(body).toEqual([
            expect.objectContaining({ id: entry.id, isFavorite: true }),
          ]);
        });
      await put(entry.id)
        .send({ isFavorite: false })
        .expect(200, { id: entry.id, isFavorite: false });
      await search('isFavorite=false')
        .expect(200)
        .expect(({ body }) => {
          expect(body).toEqual([
            expect.objectContaining({ id: entry.id, isFavorite: false }),
          ]);
        });
      for (const invalid of [
        'isFavorite=0',
        'isFavorite=true&isFavorite=false',
        'tradeStatus=pending',
        'outcome=tie',
        'direction=short',
        'sort=desc',
        'endExclusive=2026-12-11',
        'start=2026-W52',
        'end=2026-W52',
        'start=2026-02-31',
        'end=2026-02-31',
        'start=2026-12-10&start=2026-12-11',
        'end=2026-12-10&endExclusive=2026-12-11T05%3A00%3A00Z',
        'start=2026-12-12&endExclusive=2026-12-11T05%3A00%3A00Z',
      ])
        await search(invalid).expect(400);
    } finally {
      await app.close();
    }
  });
});
