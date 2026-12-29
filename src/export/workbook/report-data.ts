import { CLOSED_TRADE_STATUSES } from '../export.constants';
import { noteText } from './editor-text';
import { localDate } from './zoned-time';

/** The trade fields an export reads (no broker keys or editor state). */
export interface ExportTrade {
  createdAt: Date;
  closedAt: Date | null;
  symbol: string;
  execution: string;
  lot: number;
  entry: number;
  stopLoss: unknown;
  takeProfit: unknown;
  closedPrice: number | null;
  status: string;
  pips: number | null;
  rr: number | null;
  pnl: number | null;
  accountCurrency: string;
  source: string;
  tags: string[];
  plainText: string | null;
  reflectionPlainText: string | null;
}

export interface ExportJournal {
  createdAt: Date;
  updatedAt: Date;
  symbol: string;
  title: string | null;
  tradeId: string | null;
  tags: string[];
  isFavorite: boolean;
  isPinned: boolean | null;
  isArchived: boolean | null;
  plainText: string | null;
  /** Only a trade's own entry has one. */
  reflectionPlainText?: string | null;
}

/** A trade whose own note or reflection shows as a journal entry. */
export interface ExportTradeNote {
  id: string;
  createdAt: Date;
  updatedAt: Date;
  symbol: string;
  tags: string[];
  journalIsFavorite: boolean;
  plainText: string | null;
  /** Rich note, read when the plain text is blank. */
  editorState?: string | null;
  reflectionPlainText: string | null;
  /** Rich reflection, read when its plain text is blank. */
  reflection?: string | null;
}

/**
 * The journal entry the app shows for a trade's own content (as
 * JournalService.findByUserId does): dated when the trade was logged.
 */
export function tradeNoteAsJournal(t: ExportTradeNote): ExportJournal {
  return {
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    symbol: t.symbol,
    title: null,
    tradeId: t.id,
    tags: t.tags,
    isFavorite: t.journalIsFavorite,
    isPinned: false,
    isArchived: false,
    plainText: noteText(t.plainText, t.editorState),
    reflectionPlainText: noteText(t.reflectionPlainText, t.reflection),
  };
}

/** A stop or target level: `{ value }`, or `{ state: 'none' }` for imports. */
export function levelValue(level: unknown): number | null {
  if (level && typeof level === 'object') {
    const value = (level as { value?: unknown }).value;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

const CURRENCY = /^[A-Z]{3}$/;
/** A trade without a valid currency is never added into a monetary total. */
const currencyOf = (t: ExportTrade): string | null =>
  CURRENCY.test(t.accountCurrency ?? '') ? t.accountCurrency : null;

export const isClosedStatus = (status: string) =>
  CLOSED_TRADE_STATUSES.includes(status);

const isClosed = (t: ExportTrade) => isClosedStatus(t.status) && !!t.closedAt;

/** Two decimals, as the account currency is shown in the app. */
const money = (n: number) => Math.round(n * 100) / 100;

export interface CalendarRow {
  date: string;
  currency: string | null;
  closedTrades: number;
  wins: number;
  losses: number;
  breakEven: number;
  netPnl: number | null;
  pnlNotRecorded: number;
}

/**
 * One row per local trading day and currency with a closed trade. Daily P/L
 * is the recorded realized `pnl`; amounts are never added across currencies.
 */
export function buildCalendarRows(
  trades: ExportTrade[],
  zone: string,
  range: { from: string; to: string },
): CalendarRow[] {
  const rows = new Map<string, CalendarRow>();
  for (const t of trades) {
    if (!isClosed(t)) continue;
    const date = localDate(t.closedAt!, zone);
    if (date < range.from || date > range.to) continue;
    const currency = currencyOf(t);
    const key = `${date}|${currency ?? ''}`;
    let row = rows.get(key);
    if (!row) {
      row = {
        date,
        currency,
        closedTrades: 0,
        wins: 0,
        losses: 0,
        breakEven: 0,
        netPnl: null,
        pnlNotRecorded: 0,
      };
      rows.set(key, row);
    }
    row.closedTrades += 1;
    if (t.pnl === null || !Number.isFinite(t.pnl) || !currency) {
      row.pnlNotRecorded += 1;
      continue;
    }
    if (t.pnl > 0) row.wins += 1;
    else if (t.pnl < 0) row.losses += 1;
    else row.breakEven += 1;
    // Full precision while summing; rounded once per day below.
    row.netPnl = (row.netPnl ?? 0) + t.pnl;
  }
  for (const row of rows.values()) {
    if (row.netPnl !== null) row.netPnl = money(row.netPnl);
  }
  return [...rows.values()].sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      (a.currency ?? '').localeCompare(b.currency ?? ''),
  );
}

export interface StatsRow {
  currency: string;
  symbol?: string;
  closedTrades: number;
  wins: number;
  losses: number;
  /** 0..1 over trades with a recorded P/L; null when there are none. */
  winRate: number | null;
  netPnl: number;
  grossProfit: number;
  grossLoss: number;
  /** Null when there is no loss to divide by. */
  profitFactor: number | null;
  averageWin: number | null;
  averageLoss: number | null;
  largestWin: number | null;
  largestLoss: number | null;
  averageR: number | null;
  pnlNotRecorded: number;
}

function stats(trades: ExportTrade[], currency: string, symbol?: string) {
  const recorded = trades.filter(
    (t) => t.pnl !== null && Number.isFinite(t.pnl),
  );
  const wins = recorded.filter((t) => t.pnl! > 0).map((t) => t.pnl!);
  const losses = recorded.filter((t) => t.pnl! < 0).map((t) => t.pnl!);
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const grossProfit = sum(wins);
  const grossLoss = sum(losses);
  const rrs = trades
    .map((t) => t.rr)
    .filter((r): r is number => r !== null && Number.isFinite(r));
  const row: StatsRow = {
    currency,
    closedTrades: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRate: recorded.length ? wins.length / recorded.length : null,
    netPnl: money(grossProfit + grossLoss),
    grossProfit: money(grossProfit),
    grossLoss: money(grossLoss),
    profitFactor:
      grossLoss < 0
        ? Math.round((grossProfit / Math.abs(grossLoss)) * 100) / 100
        : null,
    averageWin: wins.length ? money(grossProfit / wins.length) : null,
    averageLoss: losses.length ? money(grossLoss / losses.length) : null,
    largestWin: wins.length
      ? money(wins.reduce((a, b) => Math.max(a, b)))
      : null,
    largestLoss: losses.length
      ? money(losses.reduce((a, b) => Math.min(a, b)))
      : null,
    averageR: rrs.length
      ? Math.round((sum(rrs) / rrs.length) * 100) / 100
      : null,
    pnlNotRecorded: trades.length - recorded.length,
  };
  if (symbol) row.symbol = symbol;
  return row;
}

/**
 * Results of trades closed in the range, per currency and per symbol and
 * currency. Trades without a valid currency are left out of the totals.
 */
export function buildAnalytics(
  trades: ExportTrade[],
  zone: string,
  range: { from: string; to: string },
): { summary: StatsRow[]; bySymbol: StatsRow[] } {
  const closed = trades.filter((t) => {
    if (!isClosed(t) || !currencyOf(t)) return false;
    const date = localDate(t.closedAt!, zone);
    return date >= range.from && date <= range.to;
  });
  const group = (key: (t: ExportTrade) => string) => {
    const map = new Map<string, ExportTrade[]>();
    for (const t of closed) {
      const k = key(t);
      const group = map.get(k);
      if (group) group.push(t);
      else map.set(k, [t]);
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  };
  return {
    summary: group((t) => t.accountCurrency).map(([c, ts]) => stats(ts, c)),
    bySymbol: group((t) => `${t.symbol}|${t.accountCurrency}`).map(
      ([k, ts]) => {
        const [symbol, currency] = k.split('|');
        return stats(ts, currency, symbol);
      },
    ),
  };
}

/** Rows each sheet will hold, used for the size cap. */
export function analyticsRowCount(a: {
  summary: StatsRow[];
  bySymbol: StatsRow[];
}): number {
  return a.summary.length + a.bySymbol.length;
}
