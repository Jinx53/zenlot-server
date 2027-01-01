import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Queue } from 'bullmq';
import { Prisma } from '../../prisma/generated/prisma/client';
import { BackgroundPrismaClient } from '../prisma/background-prisma';
import { PrismaService } from '../prisma/prisma.service';
import type { QuoteGateway } from '../quote/quote.gateway';
import { DrawdownService } from '../risk/drawdown.service';
import { TradeLogService } from '../risk/trade-log.service';
import { PostTradeGradingService } from '../evaluation/post-trade-grading.service';
import { buildMt4Statement } from '../../test/fixtures/import/mt4-statement.fixture';
import { ImportAccountCleanupService } from './import-account-cleanup.service';
import { ImportPipelineService } from './import-pipeline.service';
import { ImportProcessor } from './import.processor';
import type { ImportConfig } from './import.config';
import { ImportService } from './import.service';
import { LocalImportStorage } from './storage/import-storage';
import { ImportUndoService } from './undo.service';

// Real PostgreSQL only: IMPORT_INTEGRATION=1 and a disposable local DATABASE_URL.
const localDb =
  /^postgresql:\/\/postgres:local_test_only@127\.0\.0\.1:\d+\/postgres$/.test(
    process.env.DATABASE_URL ?? '',
  );
const integration =
  process.env.IMPORT_INTEGRATION === '1' && localDb ? describe : describe.skip;

const config: ImportConfig = {
  enabled: true,
  commitEnabled: true,
  webEnabled: false,
  maxFileBytes: 10 * 1024 * 1024,
  maxRows: 10_000,
  maxColumns: 32,
  parseTimeoutMs: 60_000,
  parserMemoryMb: 128,
  // Uploads left queued by other tests share this disposable database.
  maxQueuedReceipts: 1000,
  uploadsPerHour: 50,
  batchSize: 200,
  previewTtlMs: 86_400_000,
  uploadTtlMs: 900_000,
  webOrigins: [],
  accountKeySecret: 'integration-only-secret',
  accountKeyVersion: 1,
};

/** Production's main client is Accelerate, which rejects timeouts over 15s. */
function withAccelerateCap(client: PrismaService): PrismaService {
  return new Proxy(client, {
    get(target, prop) {
      if (prop !== '$transaction') return Reflect.get(target, prop) as unknown;
      return (fn: never, options?: { timeout?: number }) =>
        (options?.timeout ?? 0) > 15_000
          ? Promise.reject(
              new Prisma.PrismaClientKnownRequestError(
                'Interactive transactions are limited to a max timeout of 15000ms',
                { code: 'P6005', clientVersion: 'test' },
              ),
            )
          : target.$transaction(fn, options);
    },
  });
}

integration('MT4 import with disposable PostgreSQL (SCRUM-94)', () => {
  jest.setTimeout(120_000);
  let db: PrismaService;
  let direct: BackgroundPrismaClient;
  let imports: ImportService;
  let pipeline: ImportPipelineService;
  let undo: ImportUndoService;
  let tradeLog: TradeLogService;
  let grading: PostTradeGradingService;
  const coaching = jest.fn().mockResolvedValue(undefined);
  const jobs: { name: string; receiptId: string }[] = [];
  const gateway = { emitHistoryRefresh: jest.fn() } as unknown as QuoteGateway;

  beforeAll(() => {
    db = withAccelerateCap(new PrismaService());
    direct = new BackgroundPrismaClient(process.env.DATABASE_URL!);
    const storage = new LocalImportStorage(
      mkdtempSync(join(tmpdir(), 'zl-import-')),
    );
    const queue = {
      add: jest.fn((name: string, data: { receiptId: string }) => {
        jobs.push({ name, receiptId: data.receiptId });
        return Promise.resolve({});
      }),
    } as unknown as Queue;
    imports = new ImportService(db, storage, queue, config, direct);
    grading = new PostTradeGradingService(db, {
      enqueuePostTradeCoaching: coaching,
    } as never);
    pipeline = new ImportPipelineService(
      db,
      storage,
      gateway,
      config,
      grading,
      direct,
    );
    undo = new ImportUndoService(db, gateway, grading, direct);
    tradeLog = new TradeLogService(
      db,
      {} as never,
      { resolveExchangeRate: jest.fn().mockResolvedValue(1) } as never,
      new DrawdownService(db),
      { getProfile: jest.fn() } as never,
      { notifyDrawdownBreach: jest.fn() } as never,
      {} as never,
      { gradeClosedTrade: jest.fn().mockResolvedValue(undefined) } as never,
      { emitTradeClosed: jest.fn() } as never,
      { add: jest.fn() } as never,
    );
  });
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (direct) await direct.$disconnect();
  });

  async function newUser() {
    const user = await db.user.create({
      data: {
        email: `${randomUUID()}@example.test`,
        fname: 'Fixture',
        lname: 'Test',
        role: 'trader',
        password: 'not-a-real-password',
        language: 'en',
        tags: [],
        accountCurrency: 'USD',
        rules: {},
      },
    });
    await db.riskProfile.create({
      data: { userId: user.id, accountBalance: 10000 },
    });
    await db.drawdownState.create({
      data: {
        userId: user.id,
        accountBalance: 10000,
        peakBalance: 10000,
        dailyOpenBalance: 10000,
        weeklyOpenBalance: 10000,
        monthlyOpenBalance: 10000,
      },
    });
    return user.id;
  }

  /** Moves a receipt's last change past the upload window, as time would. */
  const pastUploadWindow = (receiptId: string) =>
    db.$executeRaw`UPDATE "importReceipt" SET "updatedAt" = ${new Date(
      Date.now() - config.uploadTtlMs - 60_000,
    )} WHERE "id" = ${receiptId}`;

  /** A link decision naming the candidate revision the trader is shown now. */
  const linkOf = async (userId: string, receiptId: string, itemId: string) => {
    const { items } = await imports.listItems(userId, receiptId, {
      disposition: 'possible_match',
    });
    const shown = items.find((i) => i.id === itemId);
    return {
      itemId,
      decision: 'link' as const,
      candidateRevision: shown?.candidate?.revision,
    };
  };

  const upload = (userId: string, html: string, key = randomUUID()) =>
    imports.createSession(userId, {
      surface: 'app',
      idempotencyKey: key,
      read: () =>
        Promise.resolve({ bytes: Buffer.from(html), truncated: false }),
    });

  async function parsed(userId: string, html: string) {
    const session = await upload(userId, html);
    await pipeline.parse(session.receiptId);
    return imports.getSession(userId, session.receiptId);
  }

  const liveState = async (userId: string) => {
    const [profile, dd, gov, checklists] = await Promise.all([
      db.riskProfile.findUniqueOrThrow({ where: { userId } }),
      db.drawdownState.findUniqueOrThrow({ where: { userId } }),
      db.governanceLog.count({ where: { userId } }),
      db.preTradeChecklist.count({ where: { userId } }),
    ]);
    return {
      balance: profile.accountBalance.toString(),
      drawdown: dd.accountBalance.toString(),
      peak: dd.peakBalance.toString(),
      breaches: [dd.dailyBreached, dd.weeklyBreached, dd.monthlyBreached],
      gov,
      checklists,
    };
  };

  it('imports the full fixture end to end without touching live risk', async () => {
    const userId = await newUser();
    const before = await liveState(userId);
    const { html, expected } = buildMt4Statement();

    // A manual trade that resembles ticket 50000000 (eurusd, first fixture row).
    const preview0 = await parsed(userId, html);
    expect(preview0.status).toBe('PREVIEW_READY');
    expect(preview0.report?.totals.reconciles).toBe(true);
    expect(preview0.counts).toMatchObject({
      closedTrades: 530,
      ready: 530,
      held: 0,
    });
    // Nothing is written before confirmation, and cancel writes nothing.
    expect(await db.trade.count({ where: { userId } })).toBe(0);
    await imports.cancel(userId, preview0.receiptId);
    expect(await db.trade.count({ where: { userId } })).toBe(0);

    const first =
      (await db.importItem.findFirst({
        where: { receiptId: preview0.receiptId },
      })) ?? null;
    expect(first).toBeNull(); // cancelled previews keep no rows

    const preview = await parsed(userId, html);
    const items = await imports.listItems(userId, preview.receiptId, {
      limit: 1,
    });
    const t0 = items.items[0].trade!;
    const manual = await db.trade.create({
      data: {
        userId,
        symbol: t0.instrument!,
        entry: t0.entry,
        lot: t0.lot,
        pips: 10,
        execution: t0.side,
        accountCurrency: 'USD',
        exchangeRate: 1,
        rr: 1,
        risk: 10,
        reward: 10,
        tags: ['mine'],
        plainText: 'my journal note',
        stopLoss: { value: 1, pips: 10 },
        takeProfit: { value: 2, pips: 10 },
        status: 'closed_in_profit',
        closedPrice: t0.exit,
        closedAt: new Date('2022-12-02T00:00:00Z'),
        pnl: 999,
        createdAt: new Date('2022-12-01T08:30:00Z'),
        settlementState: 'verified_applied',
        settledPnl: 999,
        settledCurrency: 'USD',
        settledBalanceEpoch: 0,
      },
    });

    await expect(
      imports.confirm(userId, preview.receiptId, preview.version),
    ).rejects.toMatchObject({
      response: { code: 'clock_confirmation_required' },
    });
    const reviewed = await imports.review(userId, preview.receiptId, {
      expectedVersion: preview.version,
      clockRule: { kind: 'fixed', offsetMinutes: 120 },
      confirmClock: true,
      confirmAccount: true,
    });
    expect(reviewed.counts).toMatchObject({ ready: 529, possibleMatch: 1 });
    // A stale version is refused.
    await expect(
      imports.review(userId, preview.receiptId, {
        expectedVersion: preview.version,
      }),
    ).rejects.toMatchObject({ response: { code: 'stale_preview' } });

    const match = await imports.listItems(userId, preview.receiptId, {
      disposition: 'possible_match',
    });
    expect(match.items).toHaveLength(1);
    expect(match.items[0].candidate?.id).toBe(manual.id);
    const decided = await imports.review(userId, preview.receiptId, {
      expectedVersion: reviewed.version,
      decisions: [await linkOf(userId, preview.receiptId, match.items[0].id)],
    });

    await imports.confirm(userId, preview.receiptId, decided.version);
    await pipeline.commit(preview.receiptId);
    const done = await imports.getSession(userId, preview.receiptId);
    expect(done.status).toBe('COMPLETED');
    expect(done.counts).toMatchObject({ created: 529, linked: 1 });
    // Retrying the original confirm after completion returns the same receipt.
    await expect(
      imports.confirm(userId, preview.receiptId, decided.version),
    ).resolves.toMatchObject({ status: 'COMPLETED' });

    const importedTrades = await db.trade.findMany({
      where: { userId, brokerExecutionKey: { not: null } },
    });
    expect(importedTrades).toHaveLength(530);
    const sum = importedTrades.reduce(
      (acc, t) => acc + Math.round((t.pnl ?? 0) * 100),
      0,
    );
    expect((sum / 100).toFixed(2)).toBe(expected.closedTradePl);
    const created = importedTrades.filter((t) => t.source === 'file_import');
    expect(created.every((t) => t.settledPnl === null)).toBe(true);
    expect(
      created.every((t) => t.settlementState === 'verified_not_applied'),
    ).toBe(true);
    expect(
      created.every(
        (t) => t.rr === null && t.risk === null && t.exchangeRate === null,
      ),
    ).toBe(true);

    const linked = await db.trade.findUniqueOrThrow({
      where: { id: manual.id },
    });
    expect(linked.plainText).toBe('my journal note');
    expect(linked.tags).toEqual(['mine']);
    expect(Number(linked.settledPnl)).toBe(999); // settlement evidence untouched
    expect(linked.pnl).toBe(Number(t0.profit));

    // Live balance, drawdown, breakers: unchanged. No governance or checklist rows.
    expect(await liveState(userId)).toEqual(before);

    // Re-uploading the same report creates nothing new.
    const again = await parsed(userId, html);
    expect(again.counts).toMatchObject({ duplicate: 530, ready: 0 });

    // Deleting an imported trade changes no balance and is remembered.
    const victim = created[5];
    await expect(
      tradeLog.deleteTrade(userId, victim.id),
    ).resolves.toMatchObject({
      balanceReversed: false,
      balanceReviewRequired: false,
    });
    expect(await liveState(userId)).toEqual(before);
    const third = await parsed(userId, html);
    expect(third.counts).toMatchObject({
      duplicate: 529,
      previouslyRemoved: 1,
    });

    // Undo: later user work wins, links are restored, nothing touches balance.
    const noted = created[10];
    await db.trade.update({
      where: { id: noted.id },
      data: { plainText: 'added later' },
    });
    const plan = await undo.preview(userId, preview.receiptId);
    expect(plan).toMatchObject({ remove: 527, restore: 1, alreadyGone: 0 });
    expect(plan.conflicts).toEqual([
      expect.objectContaining({ tradeId: noted.id, reason: 'has_user_work' }),
    ]);
    const undone = await undo.undo(userId, preview.receiptId, plan.version);
    expect(undone).toMatchObject({ status: 'PARTIALLY_UNDONE', conflicts: 1 });
    expect(
      await db.trade.count({ where: { userId, source: 'file_import' } }),
    ).toBe(1);
    const restored = await db.trade.findUniqueOrThrow({
      where: { id: manual.id },
    });
    expect(restored).toMatchObject({
      pnl: 999,
      brokerExecutionKey: null,
      plainText: 'my journal note',
    });
    expect(await liveState(userId)).toEqual(before);
    // Repeating the Undo removes nothing twice.
    await expect(
      undo.undo(userId, preview.receiptId, plan.version),
    ).resolves.toBeDefined();
    expect(
      await db.trade.count({ where: { userId, source: 'file_import' } }),
    ).toBe(1);
  });

  it('stops a report from another account and refuses other users', async () => {
    const userId = await newUser();
    const { html } = buildMt4Statement({ closedTrades: 5 });
    const p = await parsed(userId, html);
    const r = await imports.review(userId, p.receiptId, {
      expectedVersion: p.version,
      clockRule: { kind: 'iana', zone: 'Europe/Athens' },
      confirmClock: true,
      confirmAccount: true,
    });
    await imports.confirm(userId, p.receiptId, r.version);
    await pipeline.commit(p.receiptId);

    const other = await parsed(
      userId,
      buildMt4Statement({ closedTrades: 5, accountNumber: '87654321' }).html,
    );
    expect(other.report?.blockers).toContain('account_mismatch');
    await expect(
      imports.confirm(userId, other.receiptId, other.version),
    ).rejects.toMatchObject({
      response: { code: 'account_mismatch' },
    });
    const eur = await parsed(
      userId,
      buildMt4Statement({ closedTrades: 5, currency: 'EUR' }).html,
    );
    expect(eur.report?.blockers).toContain('link_currency_mismatch');

    const stranger = await newUser();
    await expect(
      imports.getSession(stranger, p.receiptId),
    ).rejects.toMatchObject({
      response: { code: 'receipt_not_found' },
    });
    await expect(undo.preview(stranger, p.receiptId)).rejects.toMatchObject({
      response: { code: 'receipt_not_found' },
    });
  });

  it('enforces idempotency keys, file size and unsupported formats', async () => {
    const userId = await newUser();
    const { html } = buildMt4Statement({ closedTrades: 3 });
    const key = randomUUID();
    const a = await upload(userId, html, key);
    const b = await upload(userId, html, key);
    expect(b.receiptId).toBe(a.receiptId);
    await expect(upload(userId, `${html} `, key)).rejects.toMatchObject({
      response: { code: 'idempotency_key_reused' },
    });
    await pipeline.parse(a.receiptId);

    await expect(
      imports.createSession(userId, {
        surface: 'web',
        idempotencyKey: randomUUID(),
        read: () =>
          Promise.resolve({ bytes: Buffer.alloc(16), truncated: true }),
      }),
    ).rejects.toMatchObject({ response: { code: 'file_too_large' } });

    const pdf = await upload(userId, '%PDF-1.7 fake');
    await pipeline.parse(pdf.receiptId);
    expect(await imports.getSession(userId, pdf.receiptId)).toMatchObject({
      status: 'FAILED_TERMINAL',
      errorCode: 'unsupported_format',
    });
    const raw = await db.importReceipt.findUniqueOrThrow({
      where: { id: pdf.receiptId },
    });
    expect(raw.storageKey).toBeNull(); // raw object deleted on terminal failure
  });

  it('keeps approvals across reviews and recovers a failed Undo', async () => {
    const userId = await newUser();
    const { html } = buildMt4Statement({ closedTrades: 4 });
    const importAll = async () => {
      const p = await parsed(userId, html);
      const r = await imports.review(userId, p.receiptId, {
        expectedVersion: p.version,
        clockRule: { kind: 'fixed', offsetMinutes: 0 },
        confirmClock: true,
        confirmAccount: true,
      });
      return { p, r };
    };
    const { p: first, r: firstReview } = await importAll();
    await imports.confirm(userId, first.receiptId, firstReview.version);
    await pipeline.commit(first.receiptId);
    const victim = await db.trade.findFirstOrThrow({
      where: { userId, source: 'file_import' },
    });
    await tradeLog.deleteTrade(userId, victim.id);

    // Approving a previously removed execution survives a later review.
    const { p: second, r: reviewed } = await importAll();
    expect(reviewed.counts).toMatchObject({ previouslyRemoved: 1 });
    const removed = await imports.listItems(userId, second.receiptId, {
      disposition: 'previously_removed',
    });
    const approved = await imports.review(userId, second.receiptId, {
      expectedVersion: reviewed.version,
      decisions: [{ itemId: removed.items[0].id, decision: 'import' }],
    });
    expect(approved.counts).toMatchObject({ ready: 1, previouslyRemoved: 0 });
    const later = await imports.review(userId, second.receiptId, {
      expectedVersion: approved.version,
      confirmAccount: true,
    });
    expect(later.counts).toMatchObject({ ready: 1, previouslyRemoved: 0 });
    await imports.confirm(userId, second.receiptId, later.version);
    await pipeline.commit(second.receiptId);
    expect(
      await db.trade.count({ where: { userId, source: 'file_import' } }),
    ).toBe(4);

    // An Undo that fails part way leaves the receipt undoable.
    const plan = await undo.preview(userId, first.receiptId);
    type Planner = { plan: (...a: unknown[]) => Promise<unknown> };
    const planner = undo as unknown as Planner;
    const realPlan = planner.plan.bind(undo) as Planner['plan'];
    const planSpy = jest
      .spyOn(planner, 'plan')
      .mockRejectedValueOnce(new Error('simulated crash'));
    await expect(
      undo.undo(userId, first.receiptId, plan.version),
    ).rejects.toThrow('simulated crash');
    expect(
      await db.importReceipt.findUniqueOrThrow({
        where: { id: first.receiptId },
      }),
    ).toMatchObject({ status: 'COMPLETED', version: plan.version });

    // A note saved after planning makes that row a conflict, never a loss.
    const target = await db.importItem.findFirstOrThrow({
      where: { receiptId: first.receiptId, disposition: 'created' },
    });
    planSpy.mockImplementationOnce(async (...args: unknown[]) => {
      const real: unknown = await realPlan(...args);
      await db.trade.update({
        where: { id: target.tradeId! },
        data: { plainText: 'saved while undoing' },
      });
      return real;
    });
    const done = await undo.undo(userId, first.receiptId, plan.version);
    expect(done).toMatchObject({ status: 'PARTIALLY_UNDONE', conflicts: 1 });
    expect(
      await db.trade.findUniqueOrThrow({ where: { id: target.tradeId! } }),
    ).toMatchObject({ plainText: 'saved while undoing' });
    planSpy.mockRestore();

    // Later previews still show the kept trade as a conflict (review).
    const shown = await undo.preview(userId, first.receiptId);
    expect(shown).toMatchObject({ remove: 0, restore: 0 });
    expect(shown.conflicts).toEqual([
      expect.objectContaining({
        itemId: target.id,
        action: 'remove',
        reason: 'edited_after_import',
      }),
    ]);

    // Repeating Undo keeps reporting the conflict still in place.
    const current = await db.importReceipt.findUniqueOrThrow({
      where: { id: first.receiptId },
    });
    const again = await undo.undo(userId, first.receiptId, current.version);
    expect(again).toMatchObject({ status: 'PARTIALLY_UNDONE', conflicts: 1 });

    // Deleting the trade Undo kept is still remembered as a deliberate removal.
    await tradeLog.deleteTrade(userId, target.tradeId!);
    expect(
      await db.importItem.findUniqueOrThrow({ where: { id: target.id } }),
    ).toMatchObject({ disposition: 'removed_by_user' });
  });

  it('keeps a receipt cancelled while its file was still uploading', async () => {
    const userId = await newUser();
    const key = randomUUID();
    const before = jobs.length;
    const session = await imports.createSession(userId, {
      surface: 'app',
      idempotencyKey: key,
      read: async () => {
        const pending = await db.importReceipt.findFirstOrThrow({
          where: { userId, idempotencyKey: key },
        });
        await imports.cancel(userId, pending.id);
        return { bytes: Buffer.from('<html></html>'), truncated: false };
      },
    });
    expect(session.status).toBe('CANCELLED');
    expect(jobs.length).toBe(before);
  });

  it('keeps the file reference when deleting a cancelled upload fails', async () => {
    const userId = await newUser();
    const session = await upload(
      userId,
      buildMt4Statement({ closedTrades: 2 }).html,
    );
    const storage = (imports as unknown as { storage: LocalImportStorage })
      .storage;
    const spy = jest
      .spyOn(storage, 'delete')
      .mockRejectedValueOnce(new Error('storage down'));
    await imports.cancel(userId, session.receiptId);
    spy.mockRestore();
    const receipt = await db.importReceipt.findUniqueOrThrow({
      where: { id: session.receiptId },
    });
    expect(receipt.status).toBe('CANCELLED');
    expect(receipt.storageKey).not.toBeNull();
    expect(receipt.storageDeletedAt).toBeNull();
  });

  it('lets only one of two simultaneous uploads start', async () => {
    const userId = await newUser();
    const html = buildMt4Statement({ closedTrades: 2 }).html;
    const results = await Promise.allSettled([
      upload(userId, html),
      upload(userId, html),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r) => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0].reason).toMatchObject({
      response: { code: 'import_in_progress' },
    });
    expect(
      await db.importReceipt.count({
        where: { userId, status: { in: ['UPLOADING', 'QUEUED'] } },
      }),
    ).toBe(1);
  });

  it('keeps the hourly limit exact when uploads race at the limit', async () => {
    const userId = await newUser();
    const limited = new ImportService(
      db,
      (imports as unknown as { storage: LocalImportStorage }).storage,
      { add: jest.fn().mockResolvedValue({}) } as never,
      { ...config, uploadsPerHour: 1 },
    );
    // Earlier receipts this hour that are finished, so only the rate limit applies.
    const html = buildMt4Statement({ closedTrades: 1 }).html;
    const send = () =>
      limited.createSession(userId, {
        surface: 'app',
        idempotencyKey: randomUUID(),
        read: () =>
          Promise.resolve({ bytes: Buffer.from(html), truncated: false }),
      });
    const results = await Promise.allSettled([send(), send(), send()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await db.importReceipt.count({ where: { userId } })).toBe(1);
  });

  it('replays the same key during a race instead of refusing it', async () => {
    const userId = await newUser();
    const html = buildMt4Statement({ closedTrades: 2 }).html;
    const key = randomUUID();
    const [a, b] = await Promise.all([
      upload(userId, html, key),
      upload(userId, html, key),
    ]);
    expect(a.receiptId).toBe(b.receiptId);
  });

  it('cleans up a file stored after its receipt was cancelled, even if the first delete fails', async () => {
    const userId = await newUser();
    const storage = (imports as unknown as { storage: LocalImportStorage })
      .storage;
    const key = randomUUID();
    const realPut = storage.put.bind(storage);
    const put = jest
      .spyOn(storage, 'put')
      .mockImplementationOnce(async (k, bytes) => {
        // Cancelled while the PUT is in flight; the cancel's own delete finds nothing.
        const pending = await db.importReceipt.findFirstOrThrow({
          where: { userId, idempotencyKey: key },
        });
        await imports.cancel(userId, pending.id);
        await realPut(k, bytes);
      });
    const del = jest.spyOn(storage, 'delete');
    // The cancel leaves an in-flight upload's key alone; the upload's own
    // delete after the PUT fails once.
    del.mockRejectedValueOnce(new Error('down'));
    const session = await imports.createSession(userId, {
      surface: 'app',
      idempotencyKey: key,
      read: () =>
        Promise.resolve({
          bytes: Buffer.from('<html></html>'),
          truncated: false,
        }),
    });
    put.mockRestore();
    del.mockRestore();
    const receipt = await db.importReceipt.findUniqueOrThrow({
      where: { id: session.receiptId },
    });
    expect(receipt.status).toBe('CANCELLED');
    expect(receipt.storageKey).not.toBeNull();
    await expect(storage.get(receipt.storageKey!)).resolves.toBeTruthy();
    const processor = new ImportProcessor(
      db,
      pipeline,
      imports,
      { add: jest.fn() } as never,
      config,
    );
    // Within the upload window cleanup waits: a PUT may still be landing.
    await processor.cleanup();
    await expect(storage.get(receipt.storageKey!)).resolves.toBeTruthy();
    await pastUploadWindow(receipt.id);
    await processor.cleanup();
    const after = await db.importReceipt.findUniqueOrThrow({
      where: { id: receipt.id },
    });
    expect(after.storageKey).toBeNull();
    expect(after.status).toBe('CANCELLED');
    await expect(storage.get(receipt.storageKey!)).rejects.toThrow();
  });

  it('keeps the key when a PUT fails ambiguously, so cleanup deletes what it stored', async () => {
    const userId = await newUser();
    const storage = (imports as unknown as { storage: LocalImportStorage })
      .storage;
    const realPut = storage.put.bind(storage);
    jest.spyOn(storage, 'put').mockImplementationOnce(async (k, bytes) => {
      await realPut(k, bytes);
      throw new Error('timeout after write');
    });
    const key = randomUUID();
    await expect(
      imports.createSession(userId, {
        surface: 'app',
        idempotencyKey: key,
        read: () =>
          Promise.resolve({
            bytes: Buffer.from('<html></html>'),
            truncated: false,
          }),
      }),
    ).rejects.toMatchObject({
      response: { code: 'import_storage_unavailable' },
    });
    const receipt = await db.importReceipt.findFirstOrThrow({
      where: { userId, idempotencyKey: key },
    });
    expect(receipt.status).toBe('FAILED_TERMINAL');
    expect(receipt.storageKey).not.toBeNull();
    await pastUploadWindow(receipt.id);
    await new ImportProcessor(
      db,
      pipeline,
      imports,
      { add: jest.fn() } as never,
      config,
    ).cleanup();
    await expect(storage.get(receipt.storageKey!)).rejects.toThrow();
    expect(
      (await db.importReceipt.findUniqueOrThrow({ where: { id: receipt.id } }))
        .storageKey,
    ).toBeNull();
  });

  it('keeps a cleanup key when a cancelled upload’s PUT stores the file and then fails (review)', async () => {
    const userId = await newUser();
    const storage = (imports as unknown as { storage: LocalImportStorage })
      .storage;
    const key = randomUUID();
    const realPut = storage.put.bind(storage);
    jest.spyOn(storage, 'put').mockImplementationOnce(async (k, bytes) => {
      const pending = await db.importReceipt.findFirstOrThrow({
        where: { userId, idempotencyKey: key },
      });
      // Cancelled while the PUT is in flight...
      await imports.cancel(userId, pending.id);
      // ...which then stores the report and reports a failure.
      await realPut(k, bytes);
      throw new Error('timeout after write');
    });
    await expect(
      imports.createSession(userId, {
        surface: 'app',
        idempotencyKey: key,
        read: () =>
          Promise.resolve({
            bytes: Buffer.from('<html></html>'),
            truncated: false,
          }),
      }),
    ).rejects.toMatchObject({
      response: { code: 'import_storage_unavailable' },
    });
    const receipt = await db.importReceipt.findFirstOrThrow({
      where: { userId, idempotencyKey: key },
    });
    // Not resurrected, and the stored file still has a reference.
    expect(receipt.status).toBe('CANCELLED');
    expect(receipt.storageKey).not.toBeNull();
    await expect(storage.get(receipt.storageKey!)).resolves.toBeTruthy();
    await pastUploadWindow(receipt.id);
    await new ImportProcessor(
      db,
      pipeline,
      imports,
      { add: jest.fn() } as never,
      config,
    ).cleanup();
    await expect(storage.get(receipt.storageKey!)).rejects.toThrow();
    const after = await db.importReceipt.findUniqueOrThrow({
      where: { id: receipt.id },
    });
    expect(after.storageKey).toBeNull();
    expect(after.status).toBe('CANCELLED');
  });

  it('leaves a claimed receipt and its file alone during cleanup', async () => {
    const userId = await newUser();
    const session = await upload(
      userId,
      buildMt4Statement({ closedTrades: 2 }).html,
    );
    const before = await db.importReceipt.update({
      where: { id: session.receiptId },
      data: { status: 'PARSING', expiresAt: new Date(Date.now() - 1000) },
    });
    const processor = new ImportProcessor(
      db,
      pipeline,
      imports,
      { add: jest.fn() } as never,
      config,
    );
    const find = jest
      .spyOn(db.importReceipt, 'findMany')
      .mockResolvedValueOnce([
        { id: before.id, storageKey: before.storageKey },
      ] as never);
    const deleteRaw = jest.spyOn(pipeline, 'deleteRawObject');
    await processor.cleanup();
    expect(deleteRaw).not.toHaveBeenCalledWith(before.id, before.storageKey);
    find.mockRestore();
    deleteRaw.mockRestore();
    expect(
      await db.importReceipt.findUniqueOrThrow({ where: { id: before.id } }),
    ).toMatchObject({ status: 'PARSING', storageKey: before.storageKey });
  });

  const closedRow = (ticket: string, title = '') =>
    `<tr><td title="${title}">${ticket}</td>${[
      '2024.03.10 01:30:00',
      'buy',
      '0.10',
      'eurusd',
      '1.10000',
      '1.09500',
      '0.00000',
      '2024.03.11 09:00:00',
      '1.10500',
      '0.00',
      '0.00',
      '0.00',
      '50.00',
    ]
      .map((c) => `<td>${c}</td>`)
      .join('')}</tr>`;
  const manualTrade = (userId: string, accountCurrency: string) =>
    db.trade.create({
      data: {
        userId,
        symbol: 'EURUSD',
        entry: 1.1,
        lot: 0.1,
        pips: 0.0001,
        execution: 'buy',
        accountCurrency,
        exchangeRate: 1,
        rr: 1,
        risk: 50,
        reward: 50,
        tags: [],
        stopLoss: { value: 1.095, pips: 50 },
        takeProfit: { value: 1.105, pips: 50 },
        status: 'closed_in_profit',
        closedPrice: 1.105,
        closedAt: new Date('2024-03-11T09:00:00Z'),
        pnl: 50,
        createdAt: new Date('2024-03-10T01:30:00Z'),
      },
    });
  const reviewed = async (userId: string, html: string) => {
    const p = await parsed(userId, html);
    return imports.review(userId, p.receiptId, {
      expectedVersion: p.version,
      clockRule: { kind: 'fixed', offsetMinutes: 0 },
      confirmClock: true,
      confirmAccount: true,
    });
  };

  it('lets an approved partial close that resembles a manual trade be linked', async () => {
    const userId = await newUser();
    await manualTrade(userId, 'USD');
    const { html } = buildMt4Statement({
      closedTrades: 2,
      extraClosedRows: [closedRow('990', 'to #991')],
    });
    const first = await reviewed(userId, html);
    const held = await imports.listItems(userId, first.receiptId, {
      disposition: 'held',
    });
    const partial = held.items.find((i) => i.reasonCode === 'partial_close')!;
    const approved = await imports.review(userId, first.receiptId, {
      expectedVersion: first.version,
      decisions: [{ itemId: partial.id, decision: 'import' }],
    });
    expect(approved.counts).toMatchObject({
      possibleMatch: 1,
      awaitingDecision: 1,
    });
    // Another review keeps the approval instead of holding the row again.
    const again = await imports.review(userId, first.receiptId, {
      expectedVersion: approved.version,
      confirmAccount: true,
    });
    expect(again.counts).toMatchObject({ possibleMatch: 1, held: 0 });
    const linked = await imports.review(userId, first.receiptId, {
      expectedVersion: again.version,
      decisions: [await linkOf(userId, first.receiptId, partial.id)],
    });
    expect(linked.counts).toMatchObject({
      possibleMatch: 1,
      awaitingDecision: 0,
      held: 0,
    });
  });

  it('lets an approved re-import that resembles a manual trade be linked', async () => {
    const userId = await newUser();
    const { html } = buildMt4Statement({ closedTrades: 3 });
    const first = await reviewed(userId, html);
    await imports.confirm(userId, first.receiptId, first.version);
    await pipeline.commit(first.receiptId);
    const victim = await db.trade.findFirstOrThrow({
      where: { userId, source: 'file_import' },
    });
    await tradeLog.deleteTrade(userId, victim.id);
    // The trader logged the same trade by hand after removing the import.
    await db.trade.create({
      data: {
        userId,
        symbol: victim.symbol,
        entry: victim.entry,
        lot: victim.lot,
        pips: 0.0001,
        execution: victim.execution,
        accountCurrency: victim.accountCurrency,
        exchangeRate: 1,
        rr: 1,
        risk: 10,
        reward: 10,
        tags: [],
        stopLoss: { value: victim.entry, pips: 0 },
        takeProfit: { value: victim.entry, pips: 0 },
        status: victim.status,
        closedPrice: victim.closedPrice,
        closedAt: victim.closedAt,
        pnl: victim.pnl,
        createdAt: victim.createdAt,
      },
    });

    const second = await reviewed(userId, html);
    const removed = await imports.listItems(userId, second.receiptId, {
      disposition: 'previously_removed',
    });
    const approved = await imports.review(userId, second.receiptId, {
      expectedVersion: second.version,
      decisions: [{ itemId: removed.items[0].id, decision: 'import' }],
    });
    expect(approved.counts).toMatchObject({
      possibleMatch: 1,
      previouslyRemoved: 0,
    });
    const again = await imports.review(userId, second.receiptId, {
      expectedVersion: approved.version,
      confirmAccount: true,
    });
    expect(again.counts).toMatchObject({
      possibleMatch: 1,
      previouslyRemoved: 0,
    });
    const linked = await imports.review(userId, second.receiptId, {
      expectedVersion: again.version,
      decisions: [await linkOf(userId, second.receiptId, removed.items[0].id)],
    });
    expect(linked.counts).toMatchObject({
      possibleMatch: 1,
      previouslyRemoved: 0,
      awaitingDecision: 0,
    });
  });

  it('accounts for a trade you deleted when Undo recounts the receipt (review)', async () => {
    const userId = await newUser();
    const { html } = buildMt4Statement({ closedTrades: 2 });
    const p = await parsed(userId, html);
    const r = await imports.review(userId, p.receiptId, {
      expectedVersion: p.version,
      clockRule: { kind: 'fixed', offsetMinutes: 0 },
      confirmClock: true,
      confirmAccount: true,
    });
    await imports.confirm(userId, p.receiptId, r.version);
    await pipeline.commit(p.receiptId);
    const victim = await db.trade.findFirstOrThrow({
      where: { userId, source: 'file_import' },
    });
    await tradeLog.deleteTrade(userId, victim.id);
    const plan = await undo.preview(userId, p.receiptId);
    await undo.undo(userId, p.receiptId, plan.version);
    const { counts } = (await db.importReceipt.findUniqueOrThrow({
      where: { id: p.receiptId },
    })) as unknown as { counts: Record<string, number> };
    expect(counts).toMatchObject({
      closedTrades: 2,
      undone: 1,
      removedByUser: 1,
      created: 0,
      previouslyRemoved: 0,
    });
    // Every found trade lands in exactly one bucket.
    const buckets = [
      'ready',
      'duplicate',
      'conflict',
      'possibleMatch',
      'held',
      'previouslyRemoved',
      'created',
      'linked',
      'skipped',
      'undone',
      'undoConflicts',
      'removedByUser',
    ];
    expect(buckets.reduce((sum, k) => sum + (counts[k] ?? 0), 0)).toBe(
      counts.closedTrades,
    );
  });

  describe('linked trades follow the broker result (review)', () => {
    async function brokerRow(userId: string, wantLoss: boolean) {
      const { html } = buildMt4Statement({ closedTrades: 12 });
      const probe = await reviewed(userId, html);
      const rows = await db.importItem.findMany({
        where: { receiptId: probe.receiptId, disposition: 'ready' },
      });
      const pick = rows.find((r) => {
        const { n } = r.normalized as {
          n: { profit: string; closedReason: string | null };
        };
        return (
          Number(n.profit) < 0 === wantLoss &&
          Number(n.profit) !== 0 &&
          !n.closedReason
        );
      })!;
      await imports.cancel(userId, probe.receiptId);
      const { n } = pick.normalized as {
        n: {
          instrument: string;
          side: string;
          lot: number;
          entry: number;
          exit: number;
          openedAt: string;
          closedAt: string;
          profit: string;
          status: string;
        };
      };
      return {
        html,
        n: {
          ...n,
          openedAt: pick.openedAt!.toISOString(),
          closedAt: pick.closedAt!.toISOString(),
        },
      };
    }
    const logManual = (
      userId: string,
      n: {
        instrument: string;
        side: string;
        lot: number;
        entry: number;
        exit: number;
        openedAt: string;
        closedAt: string;
      },
      status: string,
      pnl: number | null,
    ) =>
      db.trade.create({
        data: {
          userId,
          symbol: n.instrument,
          entry: n.entry,
          lot: n.lot,
          pips: 0.0001,
          execution: n.side,
          accountCurrency: 'USD',
          exchangeRate: 1,
          rr: 1,
          risk: 10,
          reward: 10,
          tags: [],
          stopLoss: { value: n.entry, pips: 0 },
          takeProfit: { value: n.entry, pips: 0 },
          status,
          closedReason: 'take_profit',
          closedPrice: n.exit,
          closedAt: new Date(n.closedAt),
          pnl,
          createdAt: new Date(n.openedAt),
        },
      });
    async function linkAndCommit(userId: string, html: string) {
      const r = await reviewed(userId, html);
      const matches = await imports.listItems(userId, r.receiptId, {
        disposition: 'possible_match',
      });
      expect(matches.items).toHaveLength(1);
      const decided = await imports.review(userId, r.receiptId, {
        expectedVersion: r.version,
        decisions: [await linkOf(userId, r.receiptId, matches.items[0].id)],
      });
      await imports.confirm(userId, r.receiptId, decided.version);
      await pipeline.commit(r.receiptId);
      return r.receiptId;
    }

    it('shows a linked manual win as the broker loss, and Undo restores the win', async () => {
      const userId = await newUser();
      const { html, n } = await brokerRow(userId, true);
      const manual = await logManual(userId, n, 'closed_in_profit', 25);
      const receiptId = await linkAndCommit(userId, html);
      const linked = await db.trade.findUniqueOrThrow({
        where: { id: manual.id },
      });
      expect(linked).toMatchObject({
        status: 'closed_in_loss',
        pnl: Number(n.profit),
        closedReason: null,
        // The old win may already be in the balance: kept on record.
        settlementState: 'legacy_unknown',
        settledPnl: null,
      });
      const plan = await undo.preview(userId, receiptId);
      expect(plan.restore).toBe(1);
      await undo.undo(userId, receiptId, plan.version);
      expect(
        await db.trade.findUniqueOrThrow({ where: { id: manual.id } }),
      ).toMatchObject({
        status: 'closed_in_profit',
        pnl: 25,
        closedReason: 'take_profit',
        settlementState: null,
        brokerExecutionKey: null,
      });
    });

    it('recomputes realized R from the broker exit, and Undo restores it (review)', async () => {
      const userId = await newUser();
      const { html, n } = await brokerRow(userId, true);
      const manual = await logManual(userId, n, 'closed_in_profit', 25);
      // The trader's plan: a stop 20 pips away, logged as a +1R win.
      const stop = n.side === 'buy' ? n.entry - 0.002 : n.entry + 0.002;
      await db.trade.update({
        where: { id: manual.id },
        data: { stopLoss: { value: stop, pips: 20 }, rMultiple: 1 },
      });
      const receiptId = await linkAndCommit(userId, html);
      const linked = await db.trade.findUniqueOrThrow({
        where: { id: manual.id },
      });
      const move = n.side === 'buy' ? n.exit - n.entry : n.entry - n.exit;
      expect(linked.rMultiple).toBeCloseTo(move / 0.002, 6);
      expect(linked.rMultiple! < 0).toBe(Number(n.profit) < 0);
      const plan = await undo.preview(userId, receiptId);
      await undo.undo(userId, receiptId, plan.version);
      expect(
        (await db.trade.findUniqueOrThrow({ where: { id: manual.id } }))
          .rMultiple,
      ).toBe(1);
    });

    it('refuses a first link click on a trade edited since it was shown (review)', async () => {
      const userId = await newUser();
      const { html, n } = await brokerRow(userId, true);
      const manual = await logManual(userId, n, 'closed_in_profit', 25);
      const r = await reviewed(userId, html);
      const stale = await linkOf(
        userId,
        r.receiptId,
        (
          await imports.listItems(userId, r.receiptId, {
            disposition: 'possible_match',
          })
        ).items[0].id,
      );
      // The trader edits the manual trade in another tab, within tolerance.
      await db.trade.update({ where: { id: manual.id }, data: { pnl: 26 } });
      await expect(
        imports.review(userId, r.receiptId, {
          expectedVersion: r.version,
          decisions: [stale],
        }),
      ).rejects.toMatchObject({ response: { code: 'candidate_changed' } });
      const row = await db.importItem.findUniqueOrThrow({
        where: { id: stale.itemId },
      });
      expect(row.decision).toBeNull();
      // After reloading, the link approves the trade as it is now.
      const fresh = await linkOf(userId, r.receiptId, stale.itemId);
      expect(fresh.candidateRevision).not.toBe(stale.candidateRevision);
      await imports.review(userId, r.receiptId, {
        expectedVersion: r.version,
        decisions: [fresh],
      });
      expect(
        (await db.importItem.findUniqueOrThrow({ where: { id: stale.itemId } }))
          .decision,
      ).toBe('link');
    });

    it('drops a carried-over link once the trader edits that trade (review)', async () => {
      const userId = await newUser();
      const { html, n } = await brokerRow(userId, true);
      const manual = await logManual(userId, n, 'closed_in_profit', 25);
      const r = await reviewed(userId, html);
      const [item] = (
        await imports.listItems(userId, r.receiptId, {
          disposition: 'possible_match',
        })
      ).items;
      const linked = await imports.review(userId, r.receiptId, {
        expectedVersion: r.version,
        decisions: [await linkOf(userId, r.receiptId, item.id)],
      });
      // The trader edits the manual trade after approving the link, staying
      // within matching tolerance.
      await db.trade.update({
        where: { id: manual.id },
        data: { pnl: 26 },
      });
      // An unrelated review re-checks every row.
      const later = await imports.review(userId, r.receiptId, {
        expectedVersion: linked.version,
        confirmAccount: true,
      });
      const row = await db.importItem.findUniqueOrThrow({
        where: { id: item.id },
      });
      expect(row.disposition).toBe('possible_match');
      expect(row.decision).toBeNull();
      // Approving again approves the edited trade.
      const again = await imports.review(userId, r.receiptId, {
        expectedVersion: later.version,
        decisions: [await linkOf(userId, r.receiptId, item.id)],
      });
      expect(
        (await db.importItem.findUniqueOrThrow({ where: { id: item.id } }))
          .decision,
      ).toBe('link');
      await imports.confirm(userId, r.receiptId, again.version);
      await pipeline.commit(r.receiptId);
      expect(
        (await db.trade.findUniqueOrThrow({ where: { id: manual.id } }))
          .brokerExecutionKey,
      ).not.toBeNull();
    });

    it('marks a linked neutral close as applying nothing and Undo clears it again', async () => {
      const userId = await newUser();
      const { html, n } = await brokerRow(userId, false);
      const manual = await logManual(userId, n, 'closed', null);
      const receiptId = await linkAndCommit(userId, html);
      const linked = await db.trade.findUniqueOrThrow({
        where: { id: manual.id },
      });
      expect(linked).toMatchObject({
        status: 'closed_in_profit',
        settlementState: 'verified_not_applied',
      });
      // Deleting it reverses nothing and asks for no review.
      const plan = await undo.preview(userId, receiptId);
      await undo.undo(userId, receiptId, plan.version);
      expect(
        await db.trade.findUniqueOrThrow({ where: { id: manual.id } }),
      ).toMatchObject({
        status: 'closed',
        settlementState: null,
        pnl: null,
      });
    });

    it('keeps a linked legacy neutral close with a result unproven (review)', async () => {
      const userId = await newUser();
      const { html, n } = await brokerRow(userId, false);
      // Logged before the migration: neutral, with a result, no evidence.
      const manual = await logManual(userId, n, 'closed', 40);
      await linkAndCommit(userId, html);
      const linked = await db.trade.findUniqueOrThrow({
        where: { id: manual.id },
      });
      expect(linked.status).toBe('closed_in_profit');
      expect(linked.settlementState).toBe('legacy_unknown');
    });

    const latestVerdict = (tradeId: string) =>
      db.tradeVerdict.findFirstOrThrow({
        where: { tradeId },
        orderBy: { createdAt: 'desc' },
      });
    // Logged as a +1R win against a stop 20 pips away, then graded.
    async function gradedWin(
      userId: string,
      n: { side: string; entry: number },
      manual: { id: string },
    ) {
      const stop = n.side === 'buy' ? n.entry - 0.002 : n.entry + 0.002;
      await db.trade.update({
        where: { id: manual.id },
        data: { stopLoss: { value: stop, pips: 20 }, rMultiple: 1 },
      });
      await grading.gradeClosedTrade(userId, manual.id);
      expect((await latestVerdict(manual.id)).outcome).toBe('win');
      coaching.mockClear();
    }

    it('grades a graded manual trade again, silently, when the broker result replaces it and after Undo (review)', async () => {
      const userId = await newUser();
      const { html, n } = await brokerRow(userId, true);
      const manual = await logManual(userId, n, 'closed_in_profit', 25);
      await gradedWin(userId, n, manual);
      const receiptId = await linkAndCommit(userId, html);
      // The broker says it lost: the newest verdict agrees.
      expect((await latestVerdict(manual.id)).outcome).toBe('loss');
      const plan = await undo.preview(userId, receiptId);
      await undo.undo(userId, receiptId, plan.version);
      expect((await latestVerdict(manual.id)).outcome).toBe('win');
      // No coaching job for either re-grade.
      expect(coaching).not.toHaveBeenCalled();
      expect(
        await db.importItem.count({
          where: { receiptId, regradePending: true },
        }),
      ).toBe(0);
    });

    it('retries a re-grade that failed after the receipt finished (review)', async () => {
      const userId = await newUser();
      const { html, n } = await brokerRow(userId, true);
      const manual = await logManual(userId, n, 'closed_in_profit', 25);
      await gradedWin(userId, n, manual);
      // The process dies right after the commit finished.
      const spy = jest
        .spyOn(grading, 'regradeSilently')
        .mockRejectedValueOnce(new Error('worker lost'));
      const receiptId = await linkAndCommit(userId, html);
      expect(
        (await db.importReceipt.findUniqueOrThrow({ where: { id: receiptId } }))
          .status,
      ).toMatch(/^COMPLETED/);
      expect((await latestVerdict(manual.id)).outcome).toBe('win');
      expect(
        await db.importItem.count({
          where: { receiptId, regradePending: true },
        }),
      ).toBe(1);
      spy.mockRestore();
      // The dispatcher's next tick finishes it.
      await pipeline.drainPendingRegrades();
      expect((await latestVerdict(manual.id)).outcome).toBe('loss');
      expect(
        await db.importItem.count({
          where: { receiptId, regradePending: true },
        }),
      ).toBe(0);
      expect(coaching).not.toHaveBeenCalled();
    });

    it('writes no execution grade alone when the verdict write fails (review)', async () => {
      const userId = await newUser();
      const { html, n } = await brokerRow(userId, true);
      const manual = await logManual(userId, n, 'closed_in_profit', 25);
      await gradedWin(userId, n, manual);
      const grades = await db.executionGrade.count({
        where: { tradeId: manual.id },
      });
      const persist = jest
        .spyOn(
          grading as unknown as { persistVerdict: () => Promise<unknown> },
          'persistVerdict',
        )
        .mockRejectedValueOnce(new Error('verdict write failed'));
      const receiptId = await linkAndCommit(userId, html);
      persist.mockRestore();
      // Grade and verdict roll back together; the marker stays for a retry.
      expect(
        await db.executionGrade.count({ where: { tradeId: manual.id } }),
      ).toBe(grades);
      expect(
        await db.importItem.count({
          where: { receiptId, regradePending: true },
        }),
      ).toBe(1);
      await pipeline.drainPendingRegrades();
      expect(
        await db.executionGrade.count({ where: { tradeId: manual.id } }),
      ).toBe(grades + 1);
      expect((await latestVerdict(manual.id)).outcome).toBe('loss');
    });

    it('leaves an ungraded manual trade ungraded when it is linked (review control)', async () => {
      const userId = await newUser();
      const { html, n } = await brokerRow(userId, true);
      const manual = await logManual(userId, n, 'closed_in_profit', 25);
      await linkAndCommit(userId, html);
      expect(
        await db.tradeVerdict.count({ where: { tradeId: manual.id } }),
      ).toBe(0);
    });

    it.each([
      ['recorded unknown evidence', 'closed_in_profit', 'legacy_unknown'],
      ['no evidence on an old settled close', 'closed_in_profit', null],
    ])(
      'keeps a balance review for a linked trade with %s, even at a break-even broker result (review)',
      async (_label, status, evidence) => {
        const userId = await newUser();
        const { html, n } = await brokerRow(userId, true);
        const manual = await logManual(userId, n, status, 5);
        await db.trade.update({
          where: { id: manual.id },
          data: { settlementState: evidence },
        });
        await linkAndCommit(userId, html);
        const linked = await db.trade.findUniqueOrThrow({
          where: { id: manual.id },
        });
        expect(linked.settlementState).toBe('legacy_unknown');
        // The broker result says break-even: the shown P/L is zero, but the
        // old +5 may still be in the balance.
        await db.trade.update({
          where: { id: manual.id },
          data: { pnl: 0, status: 'closed' },
        });
        const balanceBefore = await db.riskProfile.findUnique({
          where: { userId },
        });
        await expect(
          tradeLog.deleteTrade(userId, manual.id),
        ).resolves.toMatchObject({
          balanceReversed: false,
          balanceReviewRequired: true,
        });
        expect(await db.riskProfile.findUnique({ where: { userId } })).toEqual(
          balanceBefore,
        );
      },
    );

    it('restores the original result and evidence on Undo of an unproven link (review)', async () => {
      const userId = await newUser();
      const { html, n } = await brokerRow(userId, true);
      const manual = await logManual(userId, n, 'closed_in_profit', 5);
      await db.trade.update({
        where: { id: manual.id },
        data: { settlementState: 'legacy_unknown' },
      });
      const receiptId = await linkAndCommit(userId, html);
      const plan = await undo.preview(userId, receiptId);
      await undo.undo(userId, receiptId, plan.version);
      expect(
        await db.trade.findUniqueOrThrow({ where: { id: manual.id } }),
      ).toMatchObject({
        status: 'closed_in_profit',
        pnl: 5,
        settlementState: 'legacy_unknown',
      });
    });

    it.each([
      ['confirmed applied', 'verified_applied', 5, true],
      ['never applied', 'verified_not_applied', null, false],
    ])(
      'keeps %s evidence through a link (review control)',
      async (_label, evidence, settledPnl, reverses) => {
        const userId = await newUser();
        const { html, n } = await brokerRow(userId, true);
        const manual = await logManual(userId, n, 'closed_in_profit', 5);
        const profile = await db.riskProfile.findUnique({ where: { userId } });
        await db.trade.update({
          where: { id: manual.id },
          data: {
            settlementState: evidence,
            settledPnl,
            settledCurrency: settledPnl === null ? null : 'USD',
            settledAt: settledPnl === null ? null : new Date(),
            settledBalanceEpoch:
              settledPnl === null ? null : (profile?.balanceEpoch ?? 0),
          },
        });
        await linkAndCommit(userId, html);
        expect(
          (await db.trade.findUniqueOrThrow({ where: { id: manual.id } }))
            .settlementState,
        ).toBe(evidence);
        const result = await tradeLog.deleteTrade(userId, manual.id);
        expect(result).toMatchObject({ balanceReviewRequired: false });
        expect(result.balanceReversed).toBe(reverses);
      },
    );
  });

  it('never links a match logged in another currency', async () => {
    const userId = await newUser();
    await manualTrade(userId, 'EUR');
    const { html } = buildMt4Statement({
      closedTrades: 2,
      extraClosedRows: [closedRow('992')],
    });
    const r = await reviewed(userId, html);
    const matches = await imports.listItems(userId, r.receiptId, {
      disposition: 'possible_match',
    });
    expect(matches.items[0].reasonCode).toBe('match_currency_differs');
    await expect(
      imports.review(userId, r.receiptId, {
        expectedVersion: r.version,
        decisions: [await linkOf(userId, r.receiptId, matches.items[0].id)],
      }),
    ).rejects.toMatchObject({ response: { code: 'decision_not_allowed' } });
    const kept = await imports.review(userId, r.receiptId, {
      expectedVersion: r.version,
      decisions: [{ itemId: matches.items[0].id, decision: 'keep_both' }],
    });
    expect(kept.counts).toMatchObject({ awaitingDecision: 0 });
  });

  it('holds a ready row whose deal was deleted after its preview was built', async () => {
    const userId = await newUser();
    const { html } = buildMt4Statement({ closedTrades: 2 });
    const prepare = async () => {
      const p = await parsed(userId, html);
      return imports.review(userId, p.receiptId, {
        expectedVersion: p.version,
        clockRule: { kind: 'fixed', offsetMinutes: 0 },
        confirmClock: true,
        confirmAccount: true,
      });
    };
    // Receipt A is previewed and left ready; receipt B imports the same deals.
    const a = await prepare();
    const b = await prepare();
    await imports.confirm(userId, b.receiptId, b.version);
    await pipeline.commit(b.receiptId);
    const victim = await db.trade.findFirstOrThrow({
      where: { userId, source: 'file_import' },
      orderBy: { createdAt: 'asc' },
    });
    await tradeLog.deleteTrade(userId, victim.id);
    const before = await db.trade.count({ where: { userId } });

    const fresh = await imports.getSession(userId, a.receiptId);
    await imports.confirm(userId, a.receiptId, fresh.version);
    await pipeline.commit(a.receiptId);
    // The deleted deal stays out; the other one is already imported.
    expect(await db.trade.count({ where: { userId } })).toBe(before);
    expect(
      await db.trade.count({
        where: { userId, brokerExecutionKey: victim.brokerExecutionKey },
      }),
    ).toBe(0);
    const held = await db.importItem.findFirstOrThrow({
      where: {
        receiptId: a.receiptId,
        executionKey: victim.brokerExecutionKey,
      },
    });
    expect(held).toMatchObject({
      disposition: 'previously_removed',
      reasonCode: 'removed_by_user',
      decision: null,
    });
    expect(
      (await db.importReceipt.findUniqueOrThrow({ where: { id: a.receiptId } }))
        .status,
    ).toBe('COMPLETED_WITH_REVIEW');
  });

  it('keeps out a deal deleted again after an older re-import approval (review)', async () => {
    const userId = await newUser();
    const { html } = buildMt4Statement({ closedTrades: 4 });
    const prepare = async () => {
      const p = await parsed(userId, html);
      return imports.review(userId, p.receiptId, {
        expectedVersion: p.version,
        clockRule: { kind: 'fixed', offsetMinutes: 0 },
        confirmClock: true,
        confirmAccount: true,
      });
    };
    const approveReimport = async (r: {
      receiptId: string;
      version: number;
    }) => {
      const [row] = (
        await imports.listItems(userId, r.receiptId, {
          disposition: 'previously_removed',
        })
      ).items;
      return imports.review(userId, r.receiptId, {
        expectedVersion: r.version,
        decisions: [{ itemId: row.id, decision: 'import' }],
      });
    };
    const first = await prepare();
    await imports.confirm(userId, first.receiptId, first.version);
    await pipeline.commit(first.receiptId);
    const victim = await db.trade.findFirstOrThrow({
      where: { userId, source: 'file_import' },
      orderBy: { createdAt: 'asc' },
    });
    await tradeLog.deleteTrade(userId, victim.id);

    // Receipt A approves bringing the deleted deal back, and waits.
    const a = await approveReimport(await prepare());
    // Receipt B re-imports it too; the trader then deletes it again.
    const b = await approveReimport(await prepare());
    await imports.confirm(userId, b.receiptId, b.version);
    await pipeline.commit(b.receiptId);
    const again = await db.trade.findFirstOrThrow({
      where: { userId, brokerExecutionKey: victim.brokerExecutionKey },
    });
    await tradeLog.deleteTrade(userId, again.id);

    // An unrelated review of A carries its old approval over.
    const later = await imports.review(userId, a.receiptId, {
      expectedVersion: a.version,
      confirmAccount: true,
    });
    await imports.confirm(userId, a.receiptId, later.version);
    await pipeline.commit(a.receiptId);
    expect(
      await db.trade.count({
        where: { userId, brokerExecutionKey: victim.brokerExecutionKey },
      }),
    ).toBe(0);
    expect(
      await db.importItem.findFirstOrThrow({
        where: {
          receiptId: a.receiptId,
          executionKey: victim.brokerExecutionKey,
        },
      }),
    ).toMatchObject({ disposition: 'previously_removed', decision: null });
  });

  it('holds only the row the database refuses and leaves the import undoable', async () => {
    const userId = await newUser();
    const r = await reviewed(
      userId,
      buildMt4Statement({ closedTrades: 4 }).html,
    );
    await imports.confirm(userId, r.receiptId, r.version);
    const real = (
      pipeline as unknown as { applyItem: (...a: unknown[]) => Promise<void> }
    ).applyItem;
    const target = await db.importItem.findFirstOrThrow({
      where: { receiptId: r.receiptId, disposition: 'ready' },
      orderBy: { ordinal: 'desc' },
    });
    const spy = jest
      .spyOn(pipeline as never, 'applyItem' as never)
      .mockImplementation(function (this: unknown, ...args: unknown[]) {
        const item = args[4] as { id: string };
        if (item.id === target.id) {
          return Promise.reject(
            new Prisma.PrismaClientKnownRequestError('out of range', {
              code: 'P2020',
              clientVersion: 'test',
            }),
          );
        }
        return real.apply(pipeline, args);
      } as never);
    await pipeline.commit(r.receiptId);
    spy.mockRestore();
    const receipt = await db.importReceipt.findUniqueOrThrow({
      where: { id: r.receiptId },
    });
    expect(receipt.status).toBe('COMPLETED_WITH_REVIEW');
    expect(receipt.counts).toMatchObject({ created: 3, held: 1 });
    expect(
      await db.importItem.findUniqueOrThrow({ where: { id: target.id } }),
    ).toMatchObject({ disposition: 'held', reasonCode: 'commit_failed' });
    const plan = await undo.preview(userId, r.receiptId);
    expect(plan.remove).toBe(3);
  });

  it('stops retrying a commit that keeps failing and holds what is left', async () => {
    const userId = await newUser();
    const r = await reviewed(
      userId,
      buildMt4Statement({ closedTrades: 2 }).html,
    );
    await imports.confirm(userId, r.receiptId, r.version);
    await db.importReceipt.update({
      where: { id: r.receiptId },
      data: { attempts: 5 },
    });
    await pipeline.commit(r.receiptId);
    const receipt = await db.importReceipt.findUniqueOrThrow({
      where: { id: r.receiptId },
    });
    expect(receipt).toMatchObject({
      status: 'COMPLETED_WITH_REVIEW',
      lastErrorCode: 'commit_incomplete',
    });
    expect(receipt.counts).toMatchObject({ created: 0, held: 2 });
    expect(
      await db.trade.count({ where: { userId, source: 'file_import' } }),
    ).toBe(0);
  });

  it('shows real clock examples for a report with nothing new (review)', async () => {
    const userId = await newUser();
    const { html } = buildMt4Statement({ closedTrades: 3 });
    const first = await reviewed(userId, html);
    await imports.confirm(userId, first.receiptId, first.version);
    await pipeline.commit(first.receiptId);
    // The same report again: every row is a duplicate, none ready.
    const again = await parsed(userId, html);
    expect(again.counts).toMatchObject({ ready: 0, duplicate: 3 });
    const picked = await imports.review(userId, again.receiptId, {
      expectedVersion: again.version,
      clockRule: { kind: 'fixed', offsetMinutes: 120 },
    });
    const session = await imports.getSession(userId, picked.receiptId);
    expect(session.samples.length).toBeGreaterThan(0);
    for (const sample of session.samples as { openedAt: string | null }[]) {
      expect(sample.openedAt).not.toBeNull();
    }
    await expect(
      imports.review(userId, picked.receiptId, {
        expectedVersion: picked.version,
        confirmClock: true,
      }),
    ).resolves.toMatchObject({ clockConfirmed: true });
  });

  it('resolves a skipped previously removed execution on commit', async () => {
    const userId = await newUser();
    const { html } = buildMt4Statement({ closedTrades: 3 });
    const importAll = async () => {
      const p = await parsed(userId, html);
      return imports.review(userId, p.receiptId, {
        expectedVersion: p.version,
        clockRule: { kind: 'fixed', offsetMinutes: 0 },
        confirmClock: true,
        confirmAccount: true,
      });
    };
    const first = await importAll();
    await imports.confirm(userId, first.receiptId, first.version);
    await pipeline.commit(first.receiptId);
    const victim = await db.trade.findFirstOrThrow({
      where: { userId, source: 'file_import' },
    });
    await tradeLog.deleteTrade(userId, victim.id);

    const second = await importAll();
    const removed = await imports.listItems(userId, second.receiptId, {
      disposition: 'previously_removed',
    });
    const skipped = await imports.review(userId, second.receiptId, {
      expectedVersion: second.version,
      decisions: [{ itemId: removed.items[0].id, decision: 'skip' }],
    });
    await imports.confirm(userId, second.receiptId, skipped.version);
    await pipeline.commit(second.receiptId);
    const receipt = await db.importReceipt.findUniqueOrThrow({
      where: { id: second.receiptId },
    });
    expect(receipt.status).toBe('COMPLETED');
    expect(receipt.counts).toMatchObject({ skipped: 1, previouslyRemoved: 0 });
  });

  it('keeps a preview parsed after cleanup selected it as stale (review)', async () => {
    const userId = await newUser();
    const { html } = buildMt4Statement({ closedTrades: 3 });
    const session = await upload(userId, html);
    // Cleanup selects the queued receipt as expired...
    await db.importReceipt.update({
      where: { id: session.receiptId },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    });
    const processor = new ImportProcessor(
      db,
      pipeline,
      imports,
      { add: jest.fn() } as never,
      config,
    );
    const selected = await db.importReceipt.findMany({
      where: { id: session.receiptId },
      select: { id: true, storageKey: true },
    });
    // ...and another worker parses it before the expiry is written.
    await pipeline.parse(session.receiptId);
    const fresh = await db.importReceipt.findUniqueOrThrow({
      where: { id: session.receiptId },
    });
    expect(fresh.status).toBe('PREVIEW_READY');
    expect(fresh.expiresAt.getTime()).toBeGreaterThan(Date.now());
    jest
      .spyOn(db.importReceipt, 'findMany')
      .mockResolvedValueOnce(selected as never);
    await processor.cleanup();
    const after = await db.importReceipt.findUniqueOrThrow({
      where: { id: session.receiptId },
    });
    expect(after.status).toBe('PREVIEW_READY');
    expect(
      await db.importItem.count({ where: { receiptId: session.receiptId } }),
    ).toBeGreaterThan(0);
  });

  describe('account deletion purge (review)', () => {
    const cleanup = () =>
      new ImportAccountCleanupService(
        db,
        (imports as unknown as { storage: LocalImportStorage }).storage,
      );
    const storage = () =>
      (imports as unknown as { storage: LocalImportStorage }).storage;

    it('leaves a restored account’s imports alone when a stale job runs', async () => {
      const userId = await newUser();
      const { html } = buildMt4Statement({ closedTrades: 3 });
      const session = await upload(userId, html);
      const before = await db.importReceipt.findUniqueOrThrow({
        where: { id: session.receiptId },
      });
      expect(before.storageKey).not.toBeNull();
      // Deletion was scheduled, then cancelled; the job survived.
      await db.user.update({
        where: { id: userId },
        data: { deletedAt: null, deleteScheduledFor: null },
      });
      await expect(cleanup().purgeUser(userId)).resolves.toBe(false);
      const after = await db.importReceipt.findUniqueOrThrow({
        where: { id: session.receiptId },
      });
      expect(after.status).toBe(before.status);
      expect(after.storageKey).toBe(before.storageKey);
      await expect(storage().get(before.storageKey!)).resolves.toBeTruthy();
    });

    it('stops imports and erases reports of an account due for deletion', async () => {
      const userId = await newUser();
      const { html } = buildMt4Statement({ closedTrades: 3 });
      const session = await upload(userId, html);
      const key = (
        await db.importReceipt.findUniqueOrThrow({
          where: { id: session.receiptId },
        })
      ).storageKey!;
      await db.user.update({
        where: { id: userId },
        data: {
          deletedAt: new Date(Date.now() - 60_000),
          deleteScheduledFor: new Date(Date.now() - 1_000),
        },
      });
      await expect(cleanup().purgeUser(userId)).resolves.toBe(true);
      const after = await db.importReceipt.findUniqueOrThrow({
        where: { id: session.receiptId },
      });
      expect(after.status).toBe('CANCELLED');
      expect(after.storageKey).toBeNull();
      await expect(storage().get(key)).rejects.toBeTruthy();
    });
  });
});
