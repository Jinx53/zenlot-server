import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import { Prisma, PrismaClient } from '../../prisma/generated/prisma/client';
import { BACKGROUND_PRISMA } from '../prisma/background-prisma';
import { PrismaService } from '../prisma/prisma.service';
import { QuoteGateway } from '../quote/quote.gateway';
import { lockAccountCurrency } from '../risk/account-currency-integrity';
import { SETTLEMENT_STATES } from '../risk/settlement-evidence';
import { countItems } from './import-preview';
import {
  TRADE_JOURNAL_COUNT,
  withTradeJournalCount,
} from '../attachments/attachment-projections';
import {
  IMPORTED_SOURCE,
  ImportError,
  RECEIPT_STATUS as S,
  UNDOABLE_STATUSES,
} from './import.constants';
import { PostTradeGradingService } from '../evaluation/post-trade-grading.service';
import { drainPendingRegrades, hasGrade } from './import-regrade';

type UndoAction = 'remove' | 'restore';
interface UndoPlanItem {
  itemId: string;
  tradeId: string | null;
  action: UndoAction;
  outcome: 'ok' | 'conflict' | 'already_gone';
  reason: string | null;
  /** The trade's updatedAt when planned; writes only land if it still holds. */
  tradeUpdatedAt?: Date;
}

interface Applied {
  pnl: number;
  closedPrice: number;
  closedAt: string;
  brokerExecutionKey?: string;
  /** Broker status and exit reason a link applied (absent on older links). */
  status?: string;
  closedReason?: string | null;
  /** Realized R a link applied (absent on older links). */
  rMultiple?: number | null;
}
interface Prior {
  pnl: number | null;
  closedPrice: number | null;
  closedAt: string | null;
  status?: string;
  closedReason?: string | null;
  settlementState?: string | null;
  rMultiple?: number | null;
}

/**
 * Undo of one receipt (PRD §8.5, TRD §9). Removes trades this import created
 * and restores manual trades it linked, only where they still hold exactly
 * what the import wrote. Later user work wins: such rows are listed as
 * conflicts and left alone. Undo never runs settlement or any balance,
 * exposure or drawdown change; retries skip what is already undone.
 */
@Injectable()
export class ImportUndoService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: QuoteGateway,
    private readonly grading: PostTradeGradingService,
    // Long transactions skip Accelerate, which rejects any timeout over 15s.
    @Optional()
    @Inject(BACKGROUND_PRISMA)
    private readonly directPrisma?: PrismaClient,
  ) {}

  /** Direct Postgres when available, for transactions longer than 15s. */
  private get longTxDb(): PrismaClient {
    return this.directPrisma ?? this.prisma;
  }

  private async owned(userId: string, receiptId: string) {
    const receipt = await this.prisma.importReceipt.findFirst({
      where: { id: receiptId, userId },
    });
    if (!receipt)
      throw new ImportError(HttpStatus.NOT_FOUND, 'receipt_not_found');
    return receipt;
  }

  private async plan(
    db: Prisma.TransactionClient | PrismaService,
    userId: string,
    receiptId: string,
  ) {
    const items = await db.importItem.findMany({
      where: {
        receiptId,
        disposition: { in: ['created', 'linked', 'undo_conflict'] },
      },
      orderBy: { ordinal: 'asc' },
    });
    const trades = await db.trade.findMany({
      where: {
        userId,
        id: { in: items.map((i) => i.tradeId).filter((x): x is string => !!x) },
      },
      include: {
        _count: {
          select: {
            ...TRADE_JOURNAL_COUNT._count.select,
            setupPatternUsages: true,
          },
        },
      },
    });
    const byId = new Map(trades.map((t) => [t.id, t]));
    return items.map((item): UndoPlanItem => {
      // A link keeps the manual values it replaced; a created trade has none.
      const action: UndoAction =
        item.disposition === 'linked' ||
        (item.disposition === 'undo_conflict' && item.priorValues !== null)
          ? 'restore'
          : 'remove';
      // An earlier Undo kept this trade: it stays kept, and every later
      // preview and retry says so instead of showing zero conflicts.
      if (item.disposition === 'undo_conflict') {
        return {
          itemId: item.id,
          tradeId: item.tradeId,
          action,
          outcome: 'conflict',
          reason: item.reasonCode,
        };
      }
      const trade = item.tradeId ? byId.get(item.tradeId) : undefined;
      if (!trade)
        return {
          itemId: item.id,
          tradeId: item.tradeId,
          action,
          outcome: 'already_gone',
          reason: null,
        };
      const base = {
        itemId: item.id,
        tradeId: item.tradeId,
        action,
        tradeUpdatedAt: trade.updatedAt,
      };
      const applied = item.appliedValues as unknown as Applied;
      const unchanged =
        trade.pnl === applied.pnl &&
        trade.closedPrice === applied.closedPrice &&
        trade.closedAt?.toISOString() ===
          new Date(applied.closedAt).toISOString() &&
        trade.brokerExecutionKey === item.executionKey &&
        (applied.status === undefined || trade.status === applied.status);
      if (!unchanged)
        return { ...base, outcome: 'conflict', reason: 'edited_after_import' };
      if (action === 'remove') {
        // Notes, reflections, attachments, linked journals, tags, favourites
        // or setups added after the import are the user's work: never lost.
        const hasUserWork =
          withTradeJournalCount(trade).hasJournal ||
          trade.tags.length > 0 ||
          trade.journalIsFavorite ||
          trade._count.setupPatternUsages > 0;
        if (hasUserWork)
          return { ...base, outcome: 'conflict', reason: 'has_user_work' };
        if (
          trade.source !== IMPORTED_SOURCE ||
          trade.settlementState !== SETTLEMENT_STATES.notApplied
        ) {
          return { ...base, outcome: 'conflict', reason: 'not_import_owned' };
        }
      }
      return { ...base, outcome: 'ok', reason: null };
    });
  }

  async preview(userId: string, receiptId: string) {
    const receipt = await this.owned(userId, receiptId);
    if (
      !UNDOABLE_STATUSES.includes(
        receipt.status as (typeof UNDOABLE_STATUSES)[number],
      )
    ) {
      throw new ImportError(HttpStatus.CONFLICT, 'receipt_not_undoable', {
        status: receipt.status,
      });
    }
    const plan = await this.plan(this.prisma, userId, receiptId);
    return {
      receiptId,
      version: receipt.version,
      remove: plan.filter((p) => p.action === 'remove' && p.outcome === 'ok')
        .length,
      restore: plan.filter((p) => p.action === 'restore' && p.outcome === 'ok')
        .length,
      alreadyGone: plan.filter((p) => p.outcome === 'already_gone').length,
      conflicts: plan
        .filter((p) => p.outcome === 'conflict')
        .map((p) => ({
          itemId: p.itemId,
          tradeId: p.tradeId,
          action: p.action,
          reason: p.reason,
        })),
    };
  }

  async undo(userId: string, receiptId: string, expectedVersion: number) {
    const receipt = await this.owned(userId, receiptId);
    if (
      [S.undone, S.partiallyUndone].includes(receipt.status as never) &&
      receipt.version === expectedVersion + 1
    ) {
      return this.preview(userId, receiptId).catch(() => ({
        receiptId,
        status: receipt.status,
      }));
    }
    if (receipt.version !== expectedVersion) {
      throw new ImportError(HttpStatus.CONFLICT, 'stale_preview', {
        version: receipt.version,
      });
    }
    let conflicts = 0;
    await this.longTxDb.$transaction(
      async (tx) => {
        await lockAccountCurrency(tx, userId);
        // The claim commits with the undo itself: a failed or interrupted
        // undo rolls back to the receipt's earlier, undoable status.
        const claimed = await tx.importReceipt.updateMany({
          where: {
            id: receiptId,
            userId,
            version: expectedVersion,
            status: { in: UNDOABLE_STATUSES },
          },
          data: { status: S.undoing, version: { increment: 1 } },
        });
        if (claimed.count !== 1)
          throw new ImportError(HttpStatus.CONFLICT, 'receipt_not_undoable');
        // Re-plan under the user lock so a concurrent edit can't slip between.
        const plan = await this.plan(tx, userId, receiptId);
        const markConflict = async (itemId: string, reason: string | null) => {
          conflicts++;
          await tx.importItem.update({
            where: { id: itemId },
            data: { disposition: 'undo_conflict', reasonCode: reason },
          });
        };
        for (const step of plan) {
          if (step.outcome === 'conflict') {
            await markConflict(step.itemId, step.reason);
            continue;
          }
          if (step.outcome === 'ok' && step.action === 'remove') {
            // Imported trades carry verified_not_applied: no balance to reverse.
            // The updatedAt check keeps a note or tag saved after planning.
            const removed = await tx.trade.deleteMany({
              where: {
                id: step.tradeId!,
                userId,
                source: IMPORTED_SOURCE,
                settlementState: SETTLEMENT_STATES.notApplied,
                updatedAt: step.tradeUpdatedAt,
              },
            });
            if (removed.count !== 1) {
              await markConflict(step.itemId, 'edited_after_import');
              continue;
            }
          }
          if (step.outcome === 'ok' && step.action === 'restore') {
            const item = await tx.importItem.findUniqueOrThrow({
              where: { id: step.itemId },
            });
            const prior = item.priorValues as unknown as Prior;
            const restored = await tx.trade.updateMany({
              where: {
                id: step.tradeId!,
                userId,
                updatedAt: step.tradeUpdatedAt,
              },
              data: {
                pnl: prior.pnl,
                closedPrice: prior.closedPrice,
                closedAt: prior.closedAt ? new Date(prior.closedAt) : null,
                // The manual status, exit reason and (when the link marked a
                // neutral close) its empty evidence come back as they were.
                ...(prior.status !== undefined && {
                  status: prior.status,
                  closedReason: prior.closedReason ?? null,
                }),
                ...(prior.settlementState === null && {
                  settlementState: null,
                }),
                ...(prior.rMultiple !== undefined && {
                  rMultiple: prior.rMultiple,
                }),
                brokerLinkId: null,
                brokerExecutionKey: null,
                brokerTicket: null,
                importedAt: null,
                executionFingerprint: null,
                brokerProfit: null,
                brokerCommission: null,
                brokerTax: null,
                brokerSwap: null,
                brokerReportCurrency: null,
                brokerProvenance: Prisma.DbNull,
              },
            });
            if (restored.count !== 1) {
              await markConflict(step.itemId, 'edited_after_import');
              continue;
            }
          }
          await tx.importItem.update({
            where: { id: step.itemId },
            data: {
              disposition: 'undone',
              // A restored trade's grade read the broker result: re-grade it.
              regradePending:
                step.outcome === 'ok' && step.action === 'restore'
                  ? await hasGrade(tx, userId, step.tradeId!)
                  : false,
            },
          });
        }
        const items = await tx.importItem.findMany({
          where: { receiptId },
          select: { disposition: true, decision: true },
        });
        const report = (receipt.report ?? {}) as {
          scannedRows?: number;
          ignored?: Record<string, number>;
        };
        // Conflicts left by an earlier attempt still keep the import in place,
        // so the status counts every outstanding one, not just this run's.
        conflicts = items.filter(
          (i) => i.disposition === 'undo_conflict',
        ).length;
        await tx.importReceipt.update({
          where: { id: receiptId },
          data: {
            status: conflicts ? S.partiallyUndone : S.undone,
            undoneAt: new Date(),
            counts: countItems(items, {
              scannedRows: report.scannedRows ?? 0,
              ignored: report.ignored ?? {},
            }) as unknown as Prisma.InputJsonValue,
          },
        });
      },
      { timeout: 60_000 },
    );
    // A restored manual trade gets its grade back in line with its own result.
    await drainPendingRegrades(this.prisma, this.grading, { receiptId });
    this.gateway.emitHistoryRefresh(userId, { receiptId });
    const after = await this.prisma.importReceipt.findUniqueOrThrow({
      where: { id: receiptId },
    });
    return {
      receiptId,
      status: after.status,
      version: after.version,
      conflicts,
    };
  }
}
