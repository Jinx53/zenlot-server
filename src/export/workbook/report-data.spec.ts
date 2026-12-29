import { trade } from './fixtures';
import { CLOSED_REFLECTION_STATUSES } from '../../trade/trade-reflection.service';
import { CLOSED_TRADE_STATUSES } from '../export.constants';
import {
  buildAnalytics,
  buildCalendarRows,
  levelValue,
  tradeNoteAsJournal,
} from './report-data';

const range = { from: '2026-12-01', to: '2026-12-31' };

describe('export report data', () => {
  it('reads stop and target levels, including imported ones', () => {
    expect(levelValue({ value: 1.2 })).toBe(1.2);
    expect(levelValue({ state: 'none' })).toBeNull();
    expect(levelValue(null)).toBeNull();
  });

  it('groups calendar days in the profile zone and never mixes currencies', () => {
    const rows = buildCalendarRows(
      [
        trade({ pnl: 100 }),
        trade({ pnl: -40 }),
        // 22:30 in Toronto on Dec 1, already Dec 2 in UTC.
        trade({ closedAt: new Date('2026-12-02T03:30:00Z'), pnl: 0 }),
        trade({ accountCurrency: 'EUR', pnl: 30 }),
        trade({ pnl: null }),
        trade({ status: 'open', closedAt: null }),
      ],
      'America/Toronto',
      range,
    );
    expect(rows).toEqual([
      {
        date: '2026-12-01',
        currency: 'EUR',
        closedTrades: 1,
        wins: 1,
        losses: 0,
        breakEven: 0,
        netPnl: 30,
        pnlNotRecorded: 0,
      },
      {
        date: '2026-12-01',
        currency: 'USD',
        closedTrades: 4,
        wins: 1,
        losses: 1,
        breakEven: 1,
        netPnl: 60,
        pnlNotRecorded: 1,
      },
    ]);
  });

  it('leaves out closes outside the range', () => {
    const rows = buildCalendarRows(
      [trade({ closedAt: new Date('2026-11-30T12:00:00Z') })],
      'UTC',
      range,
    );
    expect(rows).toEqual([]);
  });

  it('summarizes results per currency and per symbol', () => {
    const { summary, bySymbol } = buildAnalytics(
      [
        trade({ pnl: 300, rr: 3 }),
        trade({ pnl: -100, rr: 1 }),
        trade({ symbol: 'GBPUSD', pnl: -50, rr: null }),
        trade({ pnl: null }),
        trade({ accountCurrency: 'bad', pnl: 999 }),
      ],
      'UTC',
      range,
    );
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({
      currency: 'USD',
      closedTrades: 4,
      wins: 1,
      losses: 2,
      winRate: 1 / 3,
      netPnl: 150,
      grossProfit: 300,
      grossLoss: -150,
      profitFactor: 2,
      averageWin: 300,
      averageLoss: -75,
      largestWin: 300,
      largestLoss: -100,
      averageR: 2,
      pnlNotRecorded: 1,
    });
    expect(bySymbol.map((r) => [r.symbol, r.netPnl])).toEqual([
      ['EURUSD', 200],
      ['GBPUSD', -50],
    ]);
  });

  it('has no profit factor without a loss', () => {
    const { summary } = buildAnalytics([trade({ pnl: 10 })], 'UTC', range);
    expect(summary[0].profitFactor).toBeNull();
    expect(summary[0].averageLoss).toBeNull();
  });

  it('treats every status the app uses for a close as closed', () => {
    expect([...CLOSED_TRADE_STATUSES].sort()).toEqual(
      [...CLOSED_REFLECTION_STATUSES].sort(),
    );
    const rows = buildCalendarRows(
      [
        trade({ status: 'closed_in_profit', pnl: 50 }),
        trade({ status: 'closed_in_loss', pnl: -20 }),
        trade({ status: 'reached_tp', pnl: 30 }),
        trade({ status: 'reached_sl', pnl: -10 }),
      ],
      'UTC',
      range,
    );
    expect(rows[0]).toMatchObject({
      closedTrades: 4,
      wins: 2,
      losses: 2,
      netPnl: 50,
    });
    expect(
      buildAnalytics([trade({ status: 'reached_tp', pnl: 30 })], 'UTC', range)
        .summary,
    ).toHaveLength(1);
  });

  it('turns a trade note into a journal entry linked to its trade', () => {
    expect(
      tradeNoteAsJournal({
        id: 't1',
        createdAt: new Date('2026-12-02T10:00:00Z'),
        updatedAt: new Date('2026-12-02T11:00:00Z'),
        symbol: 'GBPUSD',
        tags: ['news'],
        journalIsFavorite: true,
        plainText: 'Note',
        reflectionPlainText: 'Reflection',
      }),
    ).toMatchObject({
      tradeId: 't1',
      title: null,
      isFavorite: true,
      plainText: 'Note',
      reflectionPlainText: 'Reflection',
    });
  });

  it('groups a long history quickly', () => {
    const many = Array.from({ length: 50_000 }, (_, i) =>
      trade({ pnl: i % 2 ? 10 : -5, symbol: i % 3 ? 'EURUSD' : 'GBPUSD' }),
    );
    const started = Date.now();
    const { summary, bySymbol } = buildAnalytics(many, 'UTC', range);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(summary[0].closedTrades).toBe(50_000);
    expect(summary[0].largestWin).toBe(10);
    expect(bySymbol).toHaveLength(2);
  });

  it('rounds a day once, after adding fractional-cent results', () => {
    const many = Array.from({ length: 1_000 }, () => trade({ pnl: 1.004 }));
    const [day] = buildCalendarRows(many, 'UTC', range);
    expect(day.netPnl).toBe(1004);
    expect(buildAnalytics(many, 'UTC', range).summary[0].netPnl).toBe(1004);
  });
});
