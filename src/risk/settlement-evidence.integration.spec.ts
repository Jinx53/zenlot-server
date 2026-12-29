import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { DrawdownService } from './drawdown.service';
import { TradeLogService } from './trade-log.service';
import type { RiskCalculationService } from './risk-calculation.service';
import type { RateResolverService } from './rate-resolver.service';
import type { RiskProfileService } from './risk-profile.service';
import type { NotificationsService } from '../notifications/notifications.service';
import type { EvaluationService } from '../evaluation/evaluation.service';
import type { PostTradeGradingService } from '../evaluation/post-trade-grading.service';
import type { QuoteGateway } from '../quote/quote.gateway';
import type { Queue } from 'bullmq';
import { TradeService } from '../trade/trade.service';

// Runs only against a disposable local PostgreSQL:
// SETTLEMENT_INTEGRATION=1 DATABASE_URL=postgresql://postgres:local_test_only@127.0.0.1:<port>/postgres
const localDb =
  /^postgresql:\/\/postgres:local_test_only@127\.0\.0\.1:\d+\/postgres$/.test(
    process.env.DATABASE_URL ?? '',
  );
const integration =
  process.env.SETTLEMENT_INTEGRATION === '1' && localDb
    ? describe
    : describe.skip;

integration('settlement evidence with disposable PostgreSQL (SCRUM-94)', () => {
  let db: PrismaService;
  let service: TradeLogService;

  beforeAll(() => {
    db = new PrismaService();
    const drawdown = new DrawdownService(db);
    service = new TradeLogService(
      db,
      {} as RiskCalculationService,
      {
        resolveExchangeRate: jest.fn().mockResolvedValue(1),
      } as unknown as RateResolverService,
      drawdown,
      {
        getProfile: jest.fn().mockResolvedValue({}),
      } as unknown as RiskProfileService,
      {
        notifyDrawdownBreach: jest.fn().mockResolvedValue(undefined),
      } as unknown as NotificationsService,
      {} as EvaluationService,
      {
        gradeClosedTrade: jest.fn().mockResolvedValue(undefined),
      } as unknown as PostTradeGradingService,
      { emitTradeClosed: jest.fn() } as unknown as QuoteGateway,
      { add: jest.fn() } as unknown as Queue,
    );
  });
  afterAll(async () => {
    if (db) await db.$disconnect();
  });

  async function setup(withProfile = true) {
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
    if (withProfile) {
      await db.riskProfile.create({
        data: { userId: user.id, accountBalance: 10000 },
      });
    }
    const trade = await db.trade.create({
      data: {
        userId: user.id,
        symbol: 'EURUSD',
        entry: 1.1,
        lot: 0.2,
        pips: 50,
        execution: 'buy',
        accountCurrency: 'USD',
        exchangeRate: 1,
        rr: 1,
        risk: 100,
        reward: 100,
        tags: [],
        stopLoss: { value: 1.095, pips: 50 },
        takeProfit: { value: 1.105, pips: 50 },
      },
    });
    return { userId: user.id, tradeId: trade.id };
  }

  const balance = async (userId: string) => {
    const profile = await db.riskProfile.findUnique({ where: { userId } });
    const drawdown = await db.drawdownState.findUnique({ where: { userId } });
    return {
      profile: profile ? Number(profile.accountBalance) : null,
      drawdown: drawdown ? Number(drawdown.accountBalance) : null,
    };
  };

  it('records the applied delta on close and reverses exactly it on delete', async () => {
    const { userId, tradeId } = await setup();

    const closed = await service.closeTrade(userId, tradeId, 1.105);
    expect(closed.settlementState).toBe('verified_applied');
    expect(Number(closed.settledPnl)).toBe(100);
    expect(closed.settledCurrency).toBe('USD');
    expect(closed.settledBalanceEpoch).toBe(0);
    expect(await balance(userId)).toEqual({ profile: 10100, drawdown: 10100 });

    await expect(service.deleteTrade(userId, tradeId)).resolves.toEqual({
      deleted: true,
      balanceReversed: true,
      balanceReviewRequired: false,
    });
    expect(await balance(userId)).toEqual({ profile: 10000, drawdown: 10000 });
  });

  it('never reverses after a manual balance rebase', async () => {
    const { userId, tradeId } = await setup();
    await service.closeTrade(userId, tradeId, 1.105);
    await db.riskProfile.update({
      where: { userId },
      data: { accountBalance: 12000, balanceEpoch: { increment: 1 } },
    });

    await expect(service.deleteTrade(userId, tradeId)).resolves.toMatchObject({
      balanceReversed: false,
      balanceReviewRequired: true,
      balanceReviewReason: 'balance_rebased',
    });
    expect((await balance(userId)).profile).toBe(12000);
  });

  it('changes no balance when a trade that never settled is deleted', async () => {
    const { userId, tradeId } = await setup();
    // A historical import: closed, with broker P&L, never settled.
    await db.trade.update({
      where: { id: tradeId },
      data: {
        status: 'closed_in_profit',
        pnl: 250,
        settlementState: 'verified_not_applied',
      },
    });

    await expect(service.deleteTrade(userId, tradeId)).resolves.toMatchObject({
      balanceReversed: false,
      balanceReviewRequired: false,
    });
    expect((await balance(userId)).profile).toBe(10000);
  });

  it('flags a legacy settled close instead of guessing', async () => {
    const { userId, tradeId } = await setup();
    await db.trade.update({
      where: { id: tradeId },
      data: {
        status: 'closed_in_loss',
        pnl: -80,
        settlementState: 'legacy_unknown',
      },
    });

    await expect(service.deleteTrade(userId, tradeId)).resolves.toMatchObject({
      balanceReversed: false,
      balanceReviewRequired: true,
      balanceReviewReason: 'legacy_unknown',
    });
    expect((await balance(userId)).profile).toBe(10000);
  });

  it('replays the balance outcome when a delete is retried', async () => {
    const { userId, tradeId } = await setup();
    await service.closeTrade(userId, tradeId, 1.105);
    await db.riskProfile.update({
      where: { userId },
      data: { accountBalance: 12000, balanceEpoch: { increment: 1 } },
    });
    const first = await service.deleteTrade(
      userId,
      tradeId,
      'delete_everything',
    );
    expect(first).toMatchObject({
      balanceReversed: false,
      balanceReviewRequired: true,
      balanceReviewReason: 'balance_rebased',
    });
    // The response was lost and the client retries: same answer, no reversal.
    await expect(
      service.deleteTrade(userId, tradeId, 'delete_everything'),
    ).resolves.toEqual(first);
    expect((await balance(userId)).profile).toBe(12000);

    const second = await setup();
    await service.closeTrade(second.userId, second.tradeId, 1.105);
    const reversed = await service.deleteTrade(
      second.userId,
      second.tradeId,
      'delete_everything',
    );
    expect(reversed).toMatchObject({ balanceReversed: true });
    await expect(
      service.deleteTrade(second.userId, second.tradeId, 'delete_everything'),
    ).resolves.toEqual(reversed);
    expect(await balance(second.userId)).toEqual({
      profile: 10000,
      drawdown: 10000,
    });
  });

  describe('generic edits and reopening (SCRUM-94 review)', () => {
    const trades = () =>
      new TradeService(db, {} as RiskCalculationService, service);
    const snapshot = (tradeId: string) =>
      db.trade.findUniqueOrThrow({ where: { id: tradeId } });

    it('refuses a neutral close read before a concurrent realized close', async () => {
      const { userId, tradeId } = await setup();
      const svc = trades();
      const stale = await snapshot(tradeId);
      // The realized close lands while the neutral PUT is in flight.
      await service.closeTrade(userId, tradeId, 1.105);
      jest
        .spyOn(svc, 'findOneForUser')
        .mockResolvedValueOnce({ ...stale, journalCount: 0 } as never);
      await expect(
        svc.updateForUser(tradeId, userId, { status: 'closed' } as never),
      ).rejects.toMatchObject({ response: { code: 'TRADE_CHANGED' } });
      const row = await snapshot(tradeId);
      expect(row.settlementState).toBe('verified_applied');
      expect(Number(row.settledPnl)).toBe(100);
      await expect(service.deleteTrade(userId, tradeId)).resolves.toMatchObject(
        {
          balanceReversed: true,
        },
      );
      expect(await balance(userId)).toEqual({
        profile: 10000,
        drawdown: 10000,
      });
    });

    it('refuses a stale open edit after a concurrent realized close', async () => {
      const { userId, tradeId } = await setup();
      const svc = trades();
      const stale = await snapshot(tradeId);
      await service.closeTrade(userId, tradeId, 1.105);
      jest
        .spyOn(svc, 'findOneForUser')
        .mockResolvedValueOnce({ ...stale, journalCount: 0 } as never);
      await expect(
        svc.updateForUser(tradeId, userId, {
          status: 'open',
          plainText: 'stale note',
        } as never),
      ).rejects.toMatchObject({ response: { code: 'TRADE_CHANGED' } });
      const row = await snapshot(tradeId);
      expect(row.status).toBe('closed_in_profit');
      expect(row.settlementState).toBe('verified_applied');
    });

    it('refuses a stale manual edit after an import linked the trade (review)', async () => {
      const { userId, tradeId } = await setup();
      const svc = trades();
      await svc.updateForUser(tradeId, userId, { status: 'closed' } as never);
      const stale = await snapshot(tradeId);
      // An import links the closed trade while the edit is in flight.
      await db.trade.update({
        where: { id: tradeId },
        data: { brokerExecutionKey: 'mt4:link-race', closedPrice: 1.098 },
      });
      jest
        .spyOn(svc, 'findOneForUser')
        .mockResolvedValueOnce({ ...stale, journalCount: 0 } as never);
      await expect(
        svc.updateForUser(tradeId, userId, { closedPrice: 1.2 } as never),
      ).rejects.toMatchObject({ response: { code: 'TRADE_CHANGED' } });
      expect(Number((await snapshot(tradeId)).closedPrice)).toBe(1.098);
    });

    it('never settles twice through settled, neutral, open and settled again', async () => {
      const { userId, tradeId } = await setup();
      const svc = trades();
      await service.closeTrade(userId, tradeId, 1.105);
      await svc.updateForUser(tradeId, userId, { status: 'closed' } as never);
      const relabelled = await snapshot(tradeId);
      expect(relabelled.settlementState).toBe('verified_applied');
      await expect(
        svc.updateForUser(tradeId, userId, { status: 'open' } as never),
      ).rejects.toThrow('Cannot reopen this trade');
      expect(await balance(userId)).toEqual({
        profile: 10100,
        drawdown: 10100,
      });
      await expect(service.deleteTrade(userId, tradeId)).resolves.toMatchObject(
        {
          balanceReversed: true,
        },
      );
      expect(await balance(userId)).toEqual({
        profile: 10000,
        drawdown: 10000,
      });
    });

    it('never reopens a legacy close whose settlement is unknown', async () => {
      const { userId, tradeId } = await setup();
      await db.trade.update({
        where: { id: tradeId },
        data: { status: 'closed', settlementState: 'legacy_unknown', pnl: 100 },
      });
      await expect(
        trades().updateForUser(tradeId, userId, { status: 'open' } as never),
      ).rejects.toThrow('Cannot reopen this trade');
      expect((await snapshot(tradeId)).settlementState).toBe('legacy_unknown');
    });

    it('keeps an old-release close unknown when it is relabelled (review)', async () => {
      const { userId, tradeId } = await setup();
      const svc = trades();
      // After the migration, a server still on the old release closes the
      // trade, applies +100 and writes no evidence.
      await db.trade.update({
        where: { id: tradeId },
        data: { status: 'closed_in_profit', pnl: 100, settlementState: null },
      });
      await db.riskProfile.update({
        where: { userId },
        data: { accountBalance: 10100 },
      });
      await svc.updateForUser(tradeId, userId, { status: 'closed' } as never);
      expect((await snapshot(tradeId)).settlementState).toBe('legacy_unknown');
      await expect(
        svc.updateForUser(tradeId, userId, { status: 'open' } as never),
      ).rejects.toThrow('Cannot reopen this trade');
      await expect(
        service.deleteTrade(userId, tradeId, 'delete_everything'),
      ).resolves.toMatchObject({
        balanceReversed: false,
        balanceReviewRequired: true,
        balanceReviewReason: 'legacy_unknown',
      });
      expect((await balance(userId)).profile).toBe(10100);
    });

    it('never reopens a legacy neutral close that carries a result (review)', async () => {
      const { userId, tradeId } = await setup();
      await db.trade.update({
        where: { id: tradeId },
        data: { status: 'closed', pnl: 100, settlementState: null },
      });
      await expect(
        trades().updateForUser(tradeId, userId, { status: 'open' } as never),
      ).rejects.toThrow('Cannot reopen this trade');
      expect((await snapshot(tradeId)).status).toBe('closed');
    });

    it.each([
      ['no evidence', null],
      ['unknown evidence', 'legacy_unknown'],
    ])(
      'closes an old-release reopened trade with %s for balance review, never settling again (review)',
      async (_label, evidence) => {
        const { userId, tradeId } = await setup();
        // The previous release settled +100, relabelled the trade neutral and
        // reopened it, keeping its result and close time.
        await db.trade.update({
          where: { id: tradeId },
          data: {
            status: 'open',
            pnl: 100,
            closedAt: new Date(Date.now() - 3_600_000),
            settlementState: evidence,
          },
        });
        await db.riskProfile.update({
          where: { userId },
          data: { accountBalance: 10100 },
        });
        const closed = await service.closeTrade(userId, tradeId, 1.105);
        expect(closed).toMatchObject({
          status: 'closed_in_profit',
          balanceReviewRequired: true,
          settlementState: 'legacy_unknown',
        });
        expect((await balance(userId)).profile).toBe(10100);
        // Deleting it asks for review too; nothing is reversed.
        await expect(
          service.deleteTrade(userId, tradeId),
        ).resolves.toMatchObject({
          balanceReversed: false,
          balanceReviewRequired: true,
        });
        expect((await balance(userId)).profile).toBe(10100);
      },
    );

    it('closes the same kind of trade through the status menu without settling (review)', async () => {
      const { userId, tradeId } = await setup();
      await db.trade.update({
        where: { id: tradeId },
        data: { status: 'open', pnl: 100, closedAt: new Date() },
      });
      const closed = await trades().updateForUser(tradeId, userId, {
        status: 'closed_in_profit',
        closedPrice: 1.105,
      } as never);
      expect(closed).toMatchObject({
        balanceReviewRequired: true,
        settlementState: 'legacy_unknown',
      });
      expect((await balance(userId)).profile).toBe(10000);
    });

    const oldReopened = async (userId: string, tradeId: string) =>
      db.trade.update({
        where: { id: tradeId },
        data: {
          status: 'open',
          pnl: 100,
          closedAt: new Date(Date.now() - 3_600_000),
          settlementState: null,
        },
      });

    it('keeps unknown evidence when an old-release reopened trade is closed neutrally (review)', async () => {
      const { userId, tradeId } = await setup();
      await oldReopened(userId, tradeId);
      const closed = await trades().updateForUser(tradeId, userId, {
        status: 'closed',
      } as never);
      expect(closed.settlementState).toBe('legacy_unknown');
      await expect(service.deleteTrade(userId, tradeId)).resolves.toMatchObject(
        { balanceReversed: false, balanceReviewRequired: true },
      );
    });

    it('keeps unknown evidence when the status menu closes it without a result (review)', async () => {
      const { userId, tradeId } = await setup();
      await oldReopened(userId, tradeId);
      await db.trade.update({
        where: { id: tradeId },
        data: { takeProfit: { value: 0, pips: 0 } },
      });
      const closed = await trades().updateForUser(tradeId, userId, {
        status: 'closed_in_profit',
      } as never);
      expect(closed).toMatchObject({
        pnl: null,
        settlementState: 'legacy_unknown',
        balanceReviewRequired: true,
      });
      expect((await balance(userId)).profile).toBe(10000);
    });

    it('asks for review when an old-release reopened trade is deleted while open (review)', async () => {
      const { userId, tradeId } = await setup();
      await oldReopened(userId, tradeId);
      await expect(service.deleteTrade(userId, tradeId)).resolves.toMatchObject(
        { balanceReversed: false, balanceReviewRequired: true },
      );
    });

    it('deletes a new open trade without review (review control)', async () => {
      const { userId, tradeId } = await setup();
      await expect(service.deleteTrade(userId, tradeId)).resolves.toMatchObject(
        { balanceReversed: false, balanceReviewRequired: false },
      );
    });

    it('clears the old result on a reopen that also resends risk fields (review)', async () => {
      const { userId, tradeId } = await setup();
      const svc = trades();
      await svc.updateForUser(tradeId, userId, { status: 'closed' } as never);
      await db.trade.update({ where: { id: tradeId }, data: { pnl: 0 } });
      jest
        .spyOn(
          svc as unknown as { buildRiskRecompute: () => Promise<unknown> },
          'buildRiskRecompute',
        )
        .mockResolvedValue({ risk: 100 });
      const reopened = await svc.updateForUser(tradeId, userId, {
        status: 'open',
        stopLoss: { value: 1.095, pips: 50 },
      } as never);
      expect(reopened).toMatchObject({
        pnl: null,
        closedAt: null,
        settlementState: null,
        risk: 100,
      });
      const closed = await service.closeTrade(userId, tradeId, 1.105);
      expect(closed).toMatchObject({
        balanceReviewRequired: false,
        settlementState: 'verified_applied',
      });
    });

    it('settles a trade reopened by this release once it closes again (review)', async () => {
      const { userId, tradeId } = await setup();
      const svc = trades();
      await svc.updateForUser(tradeId, userId, { status: 'closed' } as never);
      const reopened = await svc.updateForUser(tradeId, userId, {
        status: 'open',
      } as never);
      expect(reopened).toMatchObject({ pnl: null, closedAt: null });
      const closed = await service.closeTrade(userId, tradeId, 1.105);
      expect(closed).toMatchObject({
        balanceReviewRequired: false,
        settlementState: 'verified_applied',
      });
      expect((await balance(userId)).profile).toBe(10100);
    });

    it('still reopens a neutral close that applied nothing', async () => {
      const { userId, tradeId } = await setup();
      const svc = trades();
      await svc.updateForUser(tradeId, userId, { status: 'closed' } as never);
      const reopened = await svc.updateForUser(tradeId, userId, {
        status: 'open',
      } as never);
      expect(reopened.status).toBe('open');
      expect(reopened.settlementState).toBeNull();
    });
  });
});
