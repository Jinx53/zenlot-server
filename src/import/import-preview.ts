import type { Prisma } from '../../prisma/generated/prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { isValidClockRule, ClockRule } from './domain/clock';
import { normalizeTrade, NormalizedTrade } from './domain/normalize';
import {
  Classification,
  classifyTrade,
  Decision,
  ManualTradeLite,
  ReconcileContext,
} from './domain/reconcile';
import type { Mt4ClosedTrade } from './parser/mt4-html.parser';

type Db = PrismaService | Prisma.TransactionClient;

/** What an import item keeps for a closed-trade row (no header PII). */
export interface StoredTradeRow {
  raw: Mt4ClosedTrade;
  n: NormalizedTrade;
}

export interface PreviewInputs {
  userId: string;
  brokerLinkId: string | null;
  currency: string;
  clockRule: ClockRule | null;
  /** Link mappings plus this receipt's decisions; null = declined. */
  symbolMappings: Record<string, string | null>;
  attributedSwaps: Record<string, string>;
}

export interface ItemCounts {
  scannedRows: number;
  closedTrades: number;
  ready: number;
  duplicate: number;
  conflict: number;
  possibleMatch: number;
  held: number;
  previouslyRemoved: number;
  created: number;
  linked: number;
  skipped: number;
  undone: number;
  undoConflicts: number;
  /** Imported trades the trader deleted afterwards (not an Undo). */
  removedByUser: number;
  ignored: Record<string, number>;
  awaitingDecision: number;
}

export function normalizeRow(
  raw: Mt4ClosedTrade,
  inputs: PreviewInputs,
): NormalizedTrade {
  const accepted = Object.fromEntries(
    Object.entries(inputs.symbolMappings).filter(
      (e): e is [string, string] => typeof e[1] === 'string',
    ),
  );
  const n = normalizeTrade(raw, {
    currency: inputs.currency,
    clockRule: inputs.clockRule,
    symbolMappings: accepted,
    attributedSwap: inputs.attributedSwaps[raw.ticket] ?? null,
  });
  if (inputs.symbolMappings[raw.symbol] === null && !n.holdReason) {
    return { ...n, holdReason: 'unsupported_symbol' };
  }
  return n;
}

/** Loads the identity, user-deletion and manual-trade context for a preview. */
export async function loadReconcileContext(
  db: Db,
  inputs: PreviewInputs,
  rows: NormalizedTrade[],
): Promise<ReconcileContext> {
  const keys = rows.map((r) => r.executionKey);
  const instruments = [
    ...new Set(rows.map((r) => r.instrument).filter((s): s is string => !!s)),
  ];
  const existing = new Map<string, string>();
  if (inputs.brokerLinkId && keys.length) {
    const known = await db.trade.findMany({
      where: {
        userId: inputs.userId,
        brokerLinkId: inputs.brokerLinkId,
        brokerExecutionKey: { in: keys },
      },
      select: { brokerExecutionKey: true, executionFingerprint: true },
    });
    for (const k of known) {
      if (k.brokerExecutionKey)
        existing.set(k.brokerExecutionKey, k.executionFingerprint ?? '');
    }
  }
  const removed = keys.length
    ? await db.importItem.findMany({
        where: {
          disposition: 'removed_by_user',
          executionKey: { in: keys },
          receipt: { userId: inputs.userId },
        },
        select: { executionKey: true },
      })
    : [];
  const manualTrades: ManualTradeLite[] = instruments.length
    ? await db.trade.findMany({
        where: {
          userId: inputs.userId,
          source: 'manual',
          brokerExecutionKey: null,
          symbol: { in: instruments },
        },
        select: {
          id: true,
          symbol: true,
          execution: true,
          lot: true,
          entry: true,
          closedPrice: true,
          status: true,
          accountCurrency: true,
          createdAt: true,
          updatedAt: true,
        },
      })
    : [];
  const confirmedSymbols = Object.fromEntries(
    Object.entries(inputs.symbolMappings).filter(([, v]) => v !== undefined),
  );
  return {
    existing,
    removedByUser: new Set(removed.map((r) => r.executionKey!).filter(Boolean)),
    manualTrades,
    confirmedSymbols,
  };
}

export function classifyRows(
  rows: { n: NormalizedTrade; decision: Decision | null }[],
  ctx: ReconcileContext,
): Classification[] {
  // One manual trade is offered to at most one imported row.
  const offered = new Set<string>();
  return rows.map(({ n, decision }) => {
    const c = classifyTrade(n, decision, {
      ...ctx,
      manualTrades: ctx.manualTrades.filter((t) => !offered.has(t.id)),
    });
    if (c.candidateTradeId) offered.add(c.candidateTradeId);
    return c;
  });
}

export const parseClockRule = (value: unknown): ClockRule | null =>
  isValidClockRule(value) ? value : null;

const MATCH_DECISIONS = new Set(['link', 'keep_both', 'skip']);

export function countItems(
  items: { disposition: string; decision: string | null }[],
  base: { scannedRows: number; ignored: Record<string, number> },
): ItemCounts {
  const counts: ItemCounts = {
    scannedRows: base.scannedRows,
    closedTrades: 0,
    ready: 0,
    duplicate: 0,
    conflict: 0,
    possibleMatch: 0,
    held: 0,
    previouslyRemoved: 0,
    created: 0,
    linked: 0,
    skipped: 0,
    undone: 0,
    undoConflicts: 0,
    removedByUser: 0,
    ignored: base.ignored,
    awaitingDecision: 0,
  };
  for (const item of items) {
    counts.closedTrades++;
    switch (item.disposition) {
      case 'ready':
        if (item.decision === 'skip') counts.skipped++;
        else counts.ready++;
        break;
      case 'duplicate':
        counts.duplicate++;
        break;
      case 'conflict':
        counts.conflict++;
        break;
      case 'possible_match':
        counts.possibleMatch++;
        // An approved partial close still waits for its match decision.
        if (!MATCH_DECISIONS.has(item.decision ?? ''))
          counts.awaitingDecision++;
        break;
      case 'held':
        counts.held++;
        break;
      case 'previously_removed':
        counts.previouslyRemoved++;
        break;
      case 'created':
        counts.created++;
        break;
      case 'linked':
        counts.linked++;
        break;
      case 'skipped':
        counts.skipped++;
        break;
      case 'undone':
        counts.undone++;
        break;
      case 'undo_conflict':
        counts.undoConflicts++;
        break;
      case 'removed_by_user':
        counts.removedByUser++;
        break;
    }
  }
  return counts;
}
