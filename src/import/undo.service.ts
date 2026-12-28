import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '../../prisma/generated/prisma/client';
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

type UndoAction = 'remove' | 'restore';
interface UndoPlanItem {
  itemId: string;
  tradeId: string | null;
  action: UndoAction;
  outcome: 'ok' | 'conflict' | 'already_gone';
  reason: string | null;
}

interface Applied {
  pnl: number;
  closedPrice: number;
  closedAt: string;
  brokerExecutionKey?: string;
}
interface Prior {
  pnl: number | null;
  closedPrice: number | null;
  closedAt: string | null;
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
  ) {}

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
      where: { receiptId, disposition: { in: ['created', 'linked'] } },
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
      const action: UndoAction =
        item.disposition === 'created' ? 'remove' : 'restore';
      const trade = item.tradeId ? byId.get(item.tradeId) : undefined;
      const base = { itemId: item.id, tradeId: item.tradeId, action };
      if (!trade) return { ...base, outcome: 'already_gone', reason: null };
      const applied = item.appliedValues as unknown as Applied;
      const unchanged =
        trade.pnl === applied.pnl &&
        trade.closedPrice === applied.closedPrice &&
        trade.closedAt?.toISOString() ===
          new Date(applied.closedAt).toISOString() &&
        trade.brokerExecutionKey === item.executionKey;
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
    const claimed = await this.prisma.importReceipt.updateMany({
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

    let conflicts = 0;
    await this.prisma.$transaction(
      async (tx) => {
        await lockAccountCurrency(tx, userId);
        // Re-plan under the user lock so a concurrent edit can't slip between.
        const plan = await this.plan(tx, userId, receiptId);
        for (const step of plan) {
          if (step.outcome === 'conflict') {
            conflicts++;
            await tx.importItem.update({
              where: { id: step.itemId },
              data: { disposition: 'undo_conflict', reasonCode: step.reason },
            });
            continue;
          }
          if (step.outcome === 'ok' && step.action === 'remove') {
            // Imported trades carry verified_not_applied: no balance to reverse.
            await tx.trade.deleteMany({
              where: {
                id: step.tradeId!,
                userId,
                source: IMPORTED_SOURCE,
                settlementState: SETTLEMENT_STATES.notApplied,
              },
            });
          }
          if (step.outcome === 'ok' && step.action === 'restore') {
            const item = await tx.importItem.findUniqueOrThrow({
              where: { id: step.itemId },
            });
            const prior = item.priorValues as unknown as Prior;
            await tx.trade.update({
              where: { id: step.tradeId! },
              data: {
                pnl: prior.pnl,
                closedPrice: prior.closedPrice,
                closedAt: prior.closedAt ? new Date(prior.closedAt) : null,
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
          }
          await tx.importItem.update({
            where: { id: step.itemId },
            data: { disposition: 'undone' },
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
