import type { ExportJournal, ExportTrade } from './report-data';

export function trade(overrides: Partial<ExportTrade> = {}): ExportTrade {
  return {
    createdAt: new Date('2026-12-01T14:00:00Z'),
    closedAt: new Date('2026-12-01T16:00:00Z'),
    symbol: 'EURUSD',
    execution: 'buy',
    lot: 0.5,
    entry: 1.1,
    stopLoss: { value: 1.095 },
    takeProfit: { value: 1.11 },
    closedPrice: 1.105,
    status: 'closed',
    pips: 50,
    rr: 2,
    pnl: 250,
    accountCurrency: 'USD',
    source: 'manual',
    tags: ['breakout'],
    plainText: 'Clean entry',
    reflectionPlainText: null,
    ...overrides,
  };
}

export function journal(overrides: Partial<ExportJournal> = {}): ExportJournal {
  return {
    createdAt: new Date('2026-12-01T18:00:00Z'),
    updatedAt: new Date('2026-12-01T18:30:00Z'),
    symbol: 'EURUSD',
    title: 'Review',
    tradeId: null,
    tags: [],
    isFavorite: false,
    isPinned: false,
    isArchived: false,
    plainText: 'Waited for confirmation',
    ...overrides,
  };
}
