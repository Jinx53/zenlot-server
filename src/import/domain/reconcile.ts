import { getPipSize } from '../../risk/engine/instruments';
import type { NormalizedTrade } from './normalize';

/**
 * Preview classification of one closed trade (TRD §9, PRD §8.2). Identity is
 * (broker link, execution key); a resemblance to a manual trade is only ever a
 * candidate the trader links, keeps or skips one by one.
 */
export type Disposition =
  | 'ready'
  | 'duplicate'
  | 'conflict'
  | 'possible_match'
  | 'held'
  | 'previously_removed';

export type Decision = 'import' | 'link' | 'keep_both' | 'skip';

/** A possible match logged in another currency: keep or skip, never link. */
export const MATCH_CURRENCY_DIFFERS = 'match_currency_differs';

export interface ManualTradeLite {
  id: string;
  symbol: string;
  execution: string;
  lot: number;
  entry: number;
  closedPrice: number | null;
  status: string;
  accountCurrency: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface ReconcileContext {
  /** Execution key → fingerprint of the trade already imported for this link. */
  existing: Map<string, string>;
  /** Execution keys of imported trades the user deleted on purpose. */
  removedByUser: Set<string>;
  manualTrades: ManualTradeLite[];
  /** Symbol proposals the trader has confirmed (broker symbol → instrument). */
  confirmedSymbols: Record<string, string | null>;
}

export interface Classification {
  disposition: Disposition;
  reasonCode: string | null;
  candidateTradeId: string | null;
  expectedTradeRevision: Date | null;
}

const OPEN_TIME_TOLERANCE_MS = 12 * 3_600_000;
const PRICE_TOLERANCE_PIPS = 2;

function candidateFor(
  n: NormalizedTrade,
  trades: ManualTradeLite[],
): ManualTradeLite | null {
  if (!n.instrument) return null;
  const pip = getPipSize(n.instrument);
  const opened = n.openedAt ? Date.parse(n.openedAt) : null;
  let best: { trade: ManualTradeLite; score: number } | null = null;
  for (const t of trades) {
    if (t.symbol.toUpperCase() !== n.instrument) continue;
    if (t.execution !== n.side) continue;
    if (Math.abs(t.lot - n.lot) > 1e-6) continue;
    const entryPips = Math.abs(t.entry - n.entry) / pip;
    if (entryPips > PRICE_TOLERANCE_PIPS) continue;
    if (t.closedPrice !== null && t.status !== 'open') {
      if (Math.abs(t.closedPrice - n.exit) / pip > PRICE_TOLERANCE_PIPS)
        continue;
    }
    const timeGap =
      opened === null ? 0 : Math.abs(t.createdAt.getTime() - opened);
    if (opened !== null && timeGap > OPEN_TIME_TOLERANCE_MS) continue;
    const score = entryPips * 3_600_000 + timeGap;
    if (!best || score < best.score) best = { trade: t, score };
  }
  return best?.trade ?? null;
}

export function classifyTrade(
  n: NormalizedTrade,
  decision: Decision | null,
  ctx: ReconcileContext,
): Classification {
  const plain = (
    disposition: Disposition,
    reasonCode: string | null = null,
  ): Classification => ({
    disposition,
    reasonCode,
    candidateTradeId: null,
    expectedTradeRevision: null,
  });
  if (n.holdReason === 'partial_close' && decision !== null) {
    // The trader confirmed this partial close is its own complete execution
    // ('import'), or did so and then decided its match (link, keep, skip).
  } else if (n.holdReason) {
    return plain('held', n.holdReason);
  }
  if (n.symbolStatus === 'proposed' && !ctx.confirmedSymbols[n.brokerSymbol]) {
    return plain('held', 'symbol_needs_confirmation');
  }
  const known = ctx.existing.get(n.executionKey);
  if (known !== undefined) {
    return known === n.fingerprint
      ? plain('duplicate', 'already_imported')
      : plain('conflict', 'changed_since_last_import');
  }
  // Any explicit decision means the trader saw it: 'import' approves the
  // re-import, and a later link, keep or skip decides its match.
  if (ctx.removedByUser.has(n.executionKey) && decision === null) {
    return plain('previously_removed', 'removed_by_user');
  }
  const open = candidateFor(
    n,
    ctx.manualTrades.filter((t) => t.status === 'open'),
  );
  if (open) {
    // Never auto-close an open manual trade from history.
    return {
      disposition: 'held',
      reasonCode: 'open_manual_trade_match',
      candidateTradeId: open.id,
      expectedTradeRevision: open.updatedAt,
    };
  }
  const closed = candidateFor(
    n,
    ctx.manualTrades.filter((t) => t.status !== 'open'),
  );
  if (closed) {
    // A trade logged in another currency can be kept or skipped, never
    // linked: its P/L would be stored in the wrong currency.
    const sameCurrency =
      closed.accountCurrency.toUpperCase() === n.currency.toUpperCase();
    return {
      disposition: 'possible_match',
      reasonCode: sameCurrency
        ? 'resembles_manual_trade'
        : MATCH_CURRENCY_DIFFERS,
      candidateTradeId: closed.id,
      expectedTradeRevision: closed.updatedAt,
    };
  }
  return plain('ready');
}
