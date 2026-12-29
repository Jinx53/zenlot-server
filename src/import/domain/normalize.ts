import { createHash } from 'node:crypto';
import type { Mt4ClosedTrade } from '../parser/mt4-html.parser';
import { canonicalDecimal, fitsMoney, toDecimal } from '../parser/numbers';
import { getPipSize } from '../../risk/engine/instruments';
import { ClockRule, toUtc } from './clock';
import { resolveSymbol } from './symbols';

/**
 * Turns a parsed MT4 row into the record an import writes (PRD §8.1,
 * TRD §8). Pure: no network, no quotes, no settlement. Values the report
 * doesn't support stay null ("Not reported") instead of being estimated.
 */
export type LevelState =
  | {
      state: 'set';
      value: number;
      pips: number;
      provenance: 'reported_at_close';
    }
  | { state: 'none' };

export interface NormalizedTrade {
  executionKey: string;
  fingerprint: string;
  ticket: string;
  brokerSymbol: string;
  instrument: string | null;
  symbolStatus: 'resolved' | 'proposed' | 'unsupported';
  side: 'buy' | 'sell';
  lot: number;
  entry: number;
  exit: number;
  openBrokerTime: string;
  closeBrokerTime: string;
  openedAt: string | null; // ISO UTC
  closedAt: string | null;
  stopLoss: LevelState;
  takeProfit: LevelState;
  realizedPips: number | null;
  profit: string;
  commission: string;
  taxes: string;
  swapColumn: string;
  attributedSwap: string | null;
  currency: string;
  exitReason: 'sl' | 'tp' | 'stop_out' | null;
  status:
    | 'reached_sl'
    | 'reached_tp'
    | 'closed_in_profit'
    | 'closed_in_loss'
    | 'closed';
  closedReason: 'broker_sl' | 'broker_tp' | 'broker_stop_out' | null;
  partialClose: boolean;
  /** Why this row can't import as is, or null. */
  holdReason: string | null;
}

export const executionKeyOf = (ticket: string) => `mt4:${ticket}`;

/** Immutable economic identity of a closed execution (TRD §9). */
export function fingerprintOf(t: Mt4ClosedTrade, currency: string): string {
  const canonical = [
    t.ticket,
    t.side,
    canonicalDecimal(t.size),
    t.symbol.trim().toLowerCase(),
    canonicalDecimal(t.entryPrice),
    canonicalDecimal(t.exitPrice),
    t.openTime,
    t.closeTime,
    canonicalDecimal(t.profit),
    canonicalDecimal(t.commission),
    canonicalDecimal(t.taxes),
    canonicalDecimal(t.swap),
    currency.toUpperCase(),
  ].join('|');
  return createHash('sha256').update(canonical).digest('hex');
}

const round = (value: number, dp: number) =>
  Math.round((value + Number.EPSILON) * 10 ** dp) / 10 ** dp;

function level(raw: string, entry: string, pip: number): LevelState {
  if (toDecimal(raw).isZero()) return { state: 'none' };
  return {
    state: 'set',
    value: Number(raw),
    pips: round(toDecimal(raw).minus(entry).abs().div(pip).toNumber(), 1),
    provenance: 'reported_at_close',
  };
}

export function normalizeTrade(
  t: Mt4ClosedTrade,
  ctx: {
    currency: string;
    clockRule: ClockRule | null;
    symbolMappings: Record<string, string>;
    attributedSwap: string | null;
  },
): NormalizedTrade {
  const symbol = resolveSymbol(t.symbol, ctx.symbolMappings);
  const instrument = symbol.kind === 'unsupported' ? null : symbol.instrument;
  const pip = instrument ? getPipSize(instrument) : null;
  const direction = t.side === 'buy' ? 1 : -1;

  let openedAt: string | null = null;
  let closedAt: string | null = null;
  let holdReason: string | null = null;
  if (ctx.clockRule) {
    const open = toUtc(t.openTime, ctx.clockRule);
    const close = toUtc(t.closeTime, ctx.clockRule);
    if (!open.ok) holdReason = open.reasonCode;
    else if (!close.ok) holdReason = close.reasonCode;
    else if (close.utc < open.utc) holdReason = 'close_before_open';
    else {
      openedAt = open.utc.toISOString();
      closedAt = close.utc.toISOString();
    }
  }
  if (!holdReason && ctx.attributedSwap && !fitsMoney(ctx.attributedSwap))
    holdReason = 'value_out_of_range';
  if (!holdReason && symbol.kind === 'unsupported')
    holdReason = 'unsupported_symbol';
  if (!holdReason && t.partialClose) holdReason = 'partial_close';

  const profit = toDecimal(t.profit);
  const exitReason = t.exitReason;
  const status: NormalizedTrade['status'] =
    exitReason === 'sl'
      ? 'reached_sl'
      : exitReason === 'tp'
        ? 'reached_tp'
        : profit.isPositive() && !profit.isZero()
          ? 'closed_in_profit'
          : profit.isNegative()
            ? 'closed_in_loss'
            : 'closed';
  const closedReason: NormalizedTrade['closedReason'] =
    exitReason === 'sl'
      ? 'broker_sl'
      : exitReason === 'tp'
        ? 'broker_tp'
        : exitReason === 'stop_out'
          ? 'broker_stop_out'
          : null;

  return {
    executionKey: executionKeyOf(t.ticket),
    fingerprint: fingerprintOf(t, ctx.currency),
    ticket: t.ticket,
    brokerSymbol: t.symbol,
    instrument,
    symbolStatus: symbol.kind,
    side: t.side,
    lot: Number(t.size),
    entry: Number(t.entryPrice),
    exit: Number(t.exitPrice),
    openBrokerTime: t.openTime,
    closeBrokerTime: t.closeTime,
    openedAt,
    closedAt,
    stopLoss: pip ? level(t.stopLoss, t.entryPrice, pip) : { state: 'none' },
    takeProfit: pip
      ? level(t.takeProfit, t.entryPrice, pip)
      : { state: 'none' },
    realizedPips: pip
      ? round(
          toDecimal(t.exitPrice)
            .minus(t.entryPrice)
            .times(direction)
            .div(pip)
            .toNumber(),
          1,
        )
      : null,
    profit: canonicalDecimal(t.profit),
    commission: canonicalDecimal(t.commission),
    taxes: canonicalDecimal(t.taxes),
    swapColumn: canonicalDecimal(t.swap),
    attributedSwap: ctx.attributedSwap,
    currency: ctx.currency.toUpperCase(),
    exitReason,
    status: exitReason === 'stop_out' ? 'closed_in_loss' : status,
    closedReason,
    partialClose: t.partialClose,
    holdReason,
  };
}
