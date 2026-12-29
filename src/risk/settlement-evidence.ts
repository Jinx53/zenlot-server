import type { Prisma } from '../../prisma/generated/prisma/client';
import { canonicalAccountCurrency } from './account-currency-integrity';

/**
 * Settlement evidence (SCRUM-94). A trade records exactly what its close
 * applied to the live balance, in the same transaction as the balance change,
 * so a later delete reverses that amount and nothing else.
 *
 * - `verified_applied`: `settledPnl` was added to the balance in
 *   `settledCurrency` during balance epoch `settledBalanceEpoch`.
 * - `verified_not_applied`: the close provably changed no balance (no risk
 *   profile, currency mismatch, no computable P&L, neutral close, or a
 *   historical import).
 * - `legacy_unknown`: closed before evidence existed; whether (and how much)
 *   reached the balance cannot be proven, so it is never reversed blindly.
 */
export const SETTLEMENT_STATES = {
  applied: 'verified_applied',
  notApplied: 'verified_not_applied',
  legacyUnknown: 'legacy_unknown',
} as const;

export type SettlementState =
  (typeof SETTLEMENT_STATES)[keyof typeof SETTLEMENT_STATES];

/** What {@link DrawdownService#settleRealizedPnL} actually applied. */
export interface AppliedSettlement {
  /** The exact rounded delta added to the balance (may be a verified 0). */
  appliedPnl: number;
  /** riskProfile.balanceEpoch the delta was applied in. */
  balanceEpoch: number;
}

/** Fields written by the close claim before any balance is touched. If the
 * close then settles, {@link recordAppliedSettlement} overwrites them inside
 * the same transaction. */
export const NOT_APPLIED_EVIDENCE = {
  settlementState: SETTLEMENT_STATES.notApplied,
  settledPnl: null,
  settledCurrency: null,
  settledAt: null,
  settledBalanceEpoch: null,
} as const;

/** Evidence written when a close must not settle because an earlier settlement may already be in the balance. */
export const UNKNOWN_EVIDENCE = {
  settlementState: SETTLEMENT_STATES.legacyUnknown,
  settledPnl: null,
  settledCurrency: null,
  settledAt: null,
  settledBalanceEpoch: null,
} as const;

/**
 * Whether an open trade may already have settled once (SCRUM-94). The
 * previous release let a settled trade be relabelled neutral and reopened,
 * keeping its result and close time, and a stale edit there could overwrite
 * the status; such a row is open again with no evidence or with unknown
 * evidence. A trade reopened by this release has its result cleared, so a
 * new open trade never matches.
 */
export function mayHaveSettledBefore(open: {
  settlementState: string | null;
  settledPnl: unknown;
  pnl: number | null;
  closedAt: Date | null;
}): boolean {
  return (
    open.settlementState === SETTLEMENT_STATES.applied ||
    open.settlementState === SETTLEMENT_STATES.legacyUnknown ||
    // A missing field reads as empty, like a null one.
    open.settledPnl != null ||
    open.closedAt != null ||
    (open.pnl != null && open.pnl !== 0)
  );
}

/**
 * Read under the account lock, before a close claims the row: when the open
 * trade may have settled before, the close records the result but leaves the
 * balance alone and asks for a balance review.
 */
export async function closeNeedsReconciliation(
  tx: Prisma.TransactionClient,
  tradeId: string,
  userId: string,
): Promise<boolean> {
  const open = await tx.trade.findFirst({
    where: { id: tradeId, userId, status: 'open' },
    select: {
      settlementState: true,
      settledPnl: true,
      pnl: true,
      closedAt: true,
    },
  });
  return !!open && mayHaveSettledBefore(open);
}

/** Writes verified evidence after a successful settlement. A missing result
 * (no risk profile) leaves the claim's `verified_not_applied` evidence. */
export async function recordAppliedSettlement(
  tx: Prisma.TransactionClient,
  tradeId: string,
  applied: AppliedSettlement | null | undefined,
  currency: string,
): Promise<void> {
  if (!applied) return;
  await tx.trade.update({
    where: { id: tradeId },
    data: {
      settlementState: SETTLEMENT_STATES.applied,
      settledPnl: applied.appliedPnl,
      settledCurrency: canonicalAccountCurrency(currency),
      settledAt: new Date(),
      settledBalanceEpoch: applied.balanceEpoch,
    },
  });
}

export type ReversalDecision =
  | { kind: 'none' }
  | { kind: 'reverse'; amount: number }
  | { kind: 'review'; reason: ReversalReviewReason };

export type ReversalReviewReason =
  | 'legacy_unknown'
  | 'no_risk_profile'
  | 'currency_changed'
  | 'balance_rebased';

/** Statuses whose close may have settled P&L (mirrors SETTLED_STATUSES). */
const SETTLING_STATUSES = new Set([
  'closed_in_profit',
  'closed_in_loss',
  'reached_tp',
  'reached_sl',
]);

interface DeletedTradeEvidence {
  status: string;
  settlementState: string | null;
  settledPnl: { toString(): string } | number | null;
  settledCurrency: string | null;
  settledBalanceEpoch: number | null;
  pnl: number | null;
  closedAt?: Date | null;
}

/**
 * Decides what deleting a trade may do to the live balance. Only a verified,
 * non-zero `settledPnl` in the current currency and balance epoch is reversed.
 * Anything that may have touched the balance but cannot be proven is flagged
 * for the user to review instead of guessed. `pnl` is never reversed.
 */
/**
 * Whether a closed trade may have reached the balance without proof either
 * way (SCRUM-94): legacy evidence; no evidence on a settled-status close
 * (closed by a server still on the previous release after the migration);
 * or no evidence on a neutral close that carries a result, which the
 * previous release may have settled and then relabelled.
 */
export function isUnprovenSettlement(t: {
  status: string;
  settlementState: string | null;
  pnl: number | null;
}): boolean {
  if (t.settlementState === SETTLEMENT_STATES.legacyUnknown) return true;
  if (t.settlementState !== null || t.status === 'open') return false;
  return SETTLING_STATUSES.has(t.status) || (t.pnl !== null && t.pnl !== 0);
}

export function decideReversal(
  deleted: DeletedTradeEvidence,
  current: { accountCurrency: string; balanceEpoch: number | null },
): ReversalDecision {
  // Recorded unknown evidence always asks for a review: the displayed result
  // can change later (a broker link to a break-even trade sets it to zero)
  // while the original amount may still be in the balance.
  if (deleted.settlementState === SETTLEMENT_STATES.legacyUnknown) {
    return { kind: 'review', reason: 'legacy_unknown' };
  }
  // An open trade that the previous release settled, relabelled neutral and
  // reopened keeps its old result: open is no proof that nothing settled.
  if (
    deleted.status === 'open' &&
    mayHaveSettledBefore({ ...deleted, closedAt: deleted.closedAt ?? null })
  ) {
    return { kind: 'review', reason: 'legacy_unknown' };
  }
  // It may have settled, so treat it like legacy rather than as provably
  // unapplied.
  if (isUnprovenSettlement(deleted)) {
    return deleted.pnl
      ? { kind: 'review', reason: 'legacy_unknown' }
      : { kind: 'none' };
  }
  if (deleted.settlementState !== SETTLEMENT_STATES.applied) {
    return { kind: 'none' };
  }
  const amount =
    deleted.settledPnl === null ? 0 : Number(deleted.settledPnl.toString());
  if (!Number.isFinite(amount) || amount === 0) return { kind: 'none' };
  if (current.balanceEpoch === null) {
    return { kind: 'review', reason: 'no_risk_profile' };
  }
  if (
    !deleted.settledCurrency ||
    canonicalAccountCurrency(deleted.settledCurrency) !==
      canonicalAccountCurrency(current.accountCurrency)
  ) {
    return { kind: 'review', reason: 'currency_changed' };
  }
  if (deleted.settledBalanceEpoch !== current.balanceEpoch) {
    return { kind: 'review', reason: 'balance_rebased' };
  }
  return { kind: 'reverse', amount };
}
