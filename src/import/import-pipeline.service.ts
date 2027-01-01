import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '../../prisma/generated/prisma/client';
import { BACKGROUND_PRISMA } from '../prisma/background-prisma';
import { PrismaService } from '../prisma/prisma.service';
import { QuoteGateway } from '../quote/quote.gateway';
import { lockAccountCurrency } from '../risk/account-currency-integrity';
import { calculateRMultiple } from '../risk/engine/calculations';
import { executionToDirection } from '../risk/risk.mapper';
import {
  SETTLEMENT_STATES,
  isUnprovenSettlement,
} from '../risk/settlement-evidence';
import { accountKeyHmac, maskAccount } from './domain/account-key';
import type { Decision } from './domain/reconcile';
import {
  classifyRows,
  countItems,
  loadReconcileContext,
  normalizeRow,
  parseClockRule,
  PreviewInputs,
  StoredTradeRow,
} from './import-preview';
import type { ImportConfig } from './import.config';
import { IMPORTED_SOURCE, RECEIPT_STATUS as S } from './import.constants';
import {
  MT4_PARSER_VERSION,
  Mt4ParseResult,
  reportReconciles,
} from './parser/mt4-html.parser';
import { runParser } from './parser/parse-runner';
import { ImportStorage } from './storage/import-storage';
import { PostTradeGradingService } from '../evaluation/post-trade-grading.service';
import { drainPendingRegrades, hasGrade } from './import-regrade';

export const IMPORT_CONFIG = Symbol('IMPORT_CONFIG');
const LEASE_MS = 2 * 60_000;
const MAX_ATTEMPTS = 3;
/** Commit runs since confirmation before what is left is held for review. */
const MAX_COMMIT_ATTEMPTS = 5;
/** Item states the commit writes (or resolves) and may hold if it can't. */
const ELIGIBLE_ITEMS: Prisma.importItemWhereInput[] = [
  { disposition: 'ready' },
  {
    disposition: 'possible_match',
    decision: { in: ['link', 'keep_both', 'skip'] },
  },
  // A skipped previously removed row is resolved, not left for review.
  { disposition: 'previously_removed', decision: 'skip' },
];

/**
 * Errors a retry can't fix: the data itself is refused (value out of range,
 * constraint, invalid input). Connection loss, timeouts and a lost lease are
 * retried by the dispatcher.
 */
function isPermanentCommitError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientValidationError) return true;
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    return [
      'P2000',
      'P2003',
      'P2004',
      'P2006',
      'P2007',
      'P2011',
      'P2012',
      'P2019',
      'P2020',
      'P2023',
      'P2033',
    ].includes(error.code);
  }
  return false;
}

/** Report summary kept on the receipt: masked account, totals; no name. */
export interface ReceiptReport {
  maskedAccount: string;
  currency: string;
  company: string | null;
  scannedRows: number;
  ignored: Record<string, number>;
  attributedSwaps: Record<string, string>;
  totals: Mt4ParseResult['totals'] & { reconciles: boolean };
  clockConfirmed: boolean;
  suggestedClockRule: unknown;
  blockers: string[];
  warnings: string[];
}

/**
 * Background steps of an import (TRD §4, §9): parse a stored report into a
 * preview, and commit a confirmed preview. Every transition is a
 * compare-and-swap on status + lease so retries, restarts and concurrent
 * workers never apply the same work twice. Nothing here calls logTrade,
 * closeTrade, settlement or drawdown, and no notification is sent.
 */
/** Statuses whose close may settle P&L (mirrors TradeLogService's SETTLED_STATUSES). */
const SETTLING_STATUSES = new Set([
  'closed_in_profit',
  'closed_in_loss',
  'reached_tp',
  'reached_sl',
]);

/**
 * Realized R of a manual trade whose exit a link replaces (SCRUM-94): the
 * broker exit measured against the trader's entry and stop. Null when the
 * plan has no stop distance to measure against.
 */
export function linkedRMultiple(
  target: { entry: number; execution: string; stopLoss: unknown },
  exit: number,
): number | null {
  const stop = Number((target.stopLoss as { value?: unknown } | null)?.value);
  if (!Number.isFinite(stop) || stop === target.entry) return null;
  try {
    return calculateRMultiple(
      target.entry,
      exit,
      stop,
      executionToDirection(target.execution),
    );
  } catch {
    return null;
  }
}

@Injectable()
export class ImportPipelineService {
  private readonly logger = new Logger(ImportPipelineService.name);
  readonly workerId = randomUUID();

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: ImportStorage,
    private readonly gateway: QuoteGateway,
    @Inject(IMPORT_CONFIG) private readonly config: ImportConfig,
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

  private async claim(
    receiptId: string,
    from: string[],
    to: string,
  ): Promise<boolean> {
    const now = new Date();
    const { count } = await this.prisma.importReceipt.updateMany({
      where: {
        id: receiptId,
        OR: [
          { status: { in: from } },
          { status: to, leaseExpiresAt: { lt: now } },
        ],
      },
      data: {
        status: to,
        leaseOwner: this.workerId,
        leaseExpiresAt: new Date(now.getTime() + LEASE_MS),
        attempts: { increment: 1 },
      },
    });
    return count === 1;
  }

  private heldByMe(receiptId: string, status: string) {
    return { id: receiptId, status, leaseOwner: this.workerId };
  }

  async deleteRawObject(
    receiptId: string,
    storageKey: string | null,
  ): Promise<void> {
    if (!storageKey) return;
    try {
      await this.storage.delete(storageKey);
      await this.prisma.importReceipt.updateMany({
        where: { id: receiptId, storageKey },
        data: { storageKey: null, storageDeletedAt: new Date() },
      });
    } catch {
      // The cleanup job retries objects still referenced by a receipt.
      this.logger.warn(`Raw object deletion deferred for receipt ${receiptId}`);
    }
  }

  private async fail(
    receiptId: string,
    status: string,
    code: string,
    terminal: boolean,
  ) {
    const { count } = await this.prisma.importReceipt.updateMany({
      where: this.heldByMe(receiptId, status),
      data: {
        status: terminal ? S.failedTerminal : S.failedRetryable,
        lastErrorCode: code,
        leaseOwner: null,
        leaseExpiresAt: null,
        version: { increment: 1 },
      },
    });
    return count === 1;
  }

  /** QUEUED → PARSING → PREVIEW_READY (or a visible failure). */
  async parse(receiptId: string): Promise<void> {
    if (
      !(await this.claim(receiptId, [S.queued, S.failedRetryable], S.parsing))
    )
      return;
    const receipt = await this.prisma.importReceipt.findUniqueOrThrow({
      where: { id: receiptId },
    });
    if (!receipt.storageKey) {
      await this.fail(receiptId, S.parsing, 'upload_missing', true);
      return;
    }
    let bytes: Buffer;
    try {
      bytes = await this.storage.get(receipt.storageKey);
    } catch {
      const terminal = receipt.attempts >= MAX_ATTEMPTS;
      await this.fail(receiptId, S.parsing, 'storage_unavailable', terminal);
      if (terminal) await this.deleteRawObject(receiptId, receipt.storageKey);
      return;
    }
    const outcome = await runParser(bytes, {
      maxRows: this.config.maxRows,
      maxCellsPerRow: this.config.maxColumns,
      maxDepth: 256,
      timeoutMs: this.config.parseTimeoutMs,
      memoryMb: this.config.parserMemoryMb,
    });
    if (!outcome.ok) {
      const unavailable = outcome.code === 'parser_unavailable';
      if (unavailable) {
        // No report content, storage locator, or raw exception in this diagnostic.
        this.logger.error(
          'Import parser unavailable before readiness; verify compiled child and crash-dump guard deployment',
        );
      }
      const terminal = !unavailable || receipt.attempts >= MAX_ATTEMPTS;
      const failed = await this.fail(
        receiptId,
        S.parsing,
        outcome.code,
        terminal,
      );
      if (terminal && failed) {
        await this.deleteRawObject(receiptId, receipt.storageKey);
      }
      return;
    }
    if (!this.config.accountKeySecret) {
      await this.fail(receiptId, S.parsing, 'import_not_configured', true);
      await this.deleteRawObject(receiptId, receipt.storageKey);
      return;
    }
    const result = outcome.result;
    try {
      await this.savePreview(receipt.id, receipt.userId, result);
    } catch (error) {
      this.logger.error(
        `Preview save failed for receipt ${receiptId}: ${(error as Error).name}`,
      );
      const terminal = receipt.attempts >= MAX_ATTEMPTS;
      await this.fail(receiptId, S.parsing, 'preview_failed', terminal);
      if (!terminal) throw error;
    } finally {
      // The raw report is never kept once the preview exists (or failed).
      const latest = await this.prisma.importReceipt.findUnique({
        where: { id: receiptId },
      });
      if (
        latest &&
        latest.status !== S.parsing &&
        latest.status !== S.failedRetryable
      ) {
        await this.deleteRawObject(receiptId, latest.storageKey);
      }
    }
  }

  private async savePreview(
    receiptId: string,
    userId: string,
    result: Mt4ParseResult,
  ) {
    const { header } = result;
    const hmac = accountKeyHmac(
      this.config.accountKeySecret!,
      this.config.accountKeyVersion,
      {
        platform: 'mt4',
        company: header.company,
        accountNumber: header.accountNumber,
      },
    );
    const [link, user] = await Promise.all([
      this.prisma.brokerLink.findUnique({ where: { userId } }),
      this.prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: { accountCurrency: true },
      }),
    ]);
    const blockers: string[] = [];
    const warnings: string[] = [];
    if (link && link.accountKeyHmac !== hmac) blockers.push('account_mismatch');
    if (link && link.currency.toUpperCase() !== header.currency)
      blockers.push('link_currency_mismatch');
    const reconciles = reportReconciles(result.totals);
    if (!reconciles) blockers.push('report_totals_mismatch');
    if (user.accountCurrency.toUpperCase() !== header.currency)
      warnings.push('currency_differs_from_profile');
    if (result.closedTrades.length === 0 && result.held.length === 0)
      warnings.push('no_closed_trades');

    const clockRule = parseClockRule(link?.confirmedClockRule ?? null);
    const linkMappings = (link?.confirmedSymbolMappings ?? {}) as Record<
      string,
      string
    >;
    const inputs: PreviewInputs = {
      userId,
      brokerLinkId: blockers.includes('account_mismatch')
        ? null
        : (link?.id ?? null),
      currency: header.currency,
      clockRule,
      symbolMappings: linkMappings,
      attributedSwaps: result.attributedSwaps,
    };
    const rows = result.closedTrades.map((raw) => ({
      raw,
      n: normalizeRow(raw, inputs),
    }));
    const ctx = await loadReconcileContext(
      this.prisma,
      inputs,
      rows.map((r) => r.n),
    );
    const classes = classifyRows(
      rows.map((r) => ({ n: r.n, decision: null })),
      ctx,
    );

    const items: Prisma.importItemCreateManyInput[] = [];
    rows.forEach((row, i) => {
      const c = classes[i];
      items.push({
        receiptId,
        ordinal: items.length,
        sourceRowNumber: row.raw.rowNumber,
        brokerTicket: row.raw.ticket,
        executionKey: row.n.executionKey,
        fingerprint: row.n.fingerprint,
        disposition: c.disposition,
        reasonCode: c.reasonCode,
        candidateTradeId: c.candidateTradeId,
        expectedTradeRevision: c.expectedTradeRevision,
        normalized: row as unknown as Prisma.InputJsonValue,
        openedAt: row.n.openedAt ? new Date(row.n.openedAt) : null,
        closedAt: row.n.closedAt ? new Date(row.n.closedAt) : null,
      });
    });
    for (const held of result.held) {
      items.push({
        receiptId,
        ordinal: items.length,
        sourceRowNumber: held.rowNumber,
        brokerTicket: held.ticket,
        disposition: 'held',
        reasonCode: held.reasonCode,
      });
    }
    const report: ReceiptReport = {
      maskedAccount: maskAccount(header.accountNumber),
      currency: header.currency,
      company: header.company,
      scannedRows: result.scannedRows,
      ignored: result.ignored,
      attributedSwaps: result.attributedSwaps,
      totals: { ...result.totals, reconciles },
      clockConfirmed: false,
      suggestedClockRule: clockRule,
      blockers,
      warnings,
    };
    const counts = countItems(
      items as { disposition: string; decision: string | null }[],
      {
        scannedRows: result.scannedRows,
        ignored: result.ignored,
      },
    );
    await this.longTxDb.$transaction(
      async (tx) => {
        const { count } = await tx.importReceipt.updateMany({
          where: this.heldByMe(receiptId, S.parsing),
          data: {
            status: S.previewReady,
            parserVersion: MT4_PARSER_VERSION,
            report: report as unknown as Prisma.InputJsonValue,
            accountKeyHmac: hmac,
            brokerLinkId: inputs.brokerLinkId,
            clockRule: clockRule ?? Prisma.DbNull,
            symbolMappings: linkMappings,
            counts: counts as unknown as Prisma.InputJsonValue,
            expiresAt: new Date(Date.now() + this.config.previewTtlMs),
            leaseOwner: null,
            leaseExpiresAt: null,
            lastErrorCode: null,
            version: { increment: 1 },
          },
        });
        if (count !== 1) throw new Error('receipt_lease_lost');
        await tx.importItem.deleteMany({ where: { receiptId } });
        for (let i = 0; i < items.length; i += 1000) {
          await tx.importItem.createMany({ data: items.slice(i, i + 1000) });
        }
      },
      { timeout: 60_000 },
    );
  }

  /** Retries re-grades a crash or a failure left behind (any user). */
  drainPendingRegrades(): Promise<number> {
    return drainPendingRegrades(this.prisma, this.grading);
  }

  /** CONFIRMING → IMPORTING → COMPLETED[_WITH_REVIEW]. Resumable. */
  async commit(receiptId: string): Promise<void> {
    if (!(await this.claim(receiptId, [S.confirming], S.importing))) return;
    const receipt = await this.prisma.importReceipt.findUniqueOrThrow({
      where: { id: receiptId },
    });
    const report = receipt.report as unknown as ReceiptReport;
    const userId = receipt.userId;
    const clockRule = parseClockRule(receipt.clockRule);

    // Claim (or verify) the broker link at confirmation, never earlier.
    const linkId = await this.prisma.$transaction(async (tx) => {
      await lockAccountCurrency(tx, userId);
      const existing = await tx.brokerLink.findUnique({ where: { userId } });
      if (existing) {
        if (existing.accountKeyHmac !== receipt.accountKeyHmac) return null;
        return existing.id;
      }
      const created = await tx.brokerLink.create({
        data: {
          userId,
          platform: 'mt4',
          server: report.company,
          maskedAccount: report.maskedAccount,
          accountKeyHmac: receipt.accountKeyHmac!,
          keyVersion: this.config.accountKeyVersion,
          currency: report.currency,
          confirmedClockRule: clockRule ?? Prisma.DbNull,
          confirmedSymbolMappings: {},
        },
      });
      return created.id;
    });
    if (!linkId) {
      await this.fail(receiptId, S.importing, 'account_mismatch', true);
      return;
    }

    const eligible = await this.prisma.importItem.findMany({
      where: { receiptId, OR: ELIGIBLE_ITEMS },
      orderBy: { ordinal: 'asc' },
    });
    // A commit that keeps failing stops retrying: what was written stays
    // (and can be undone), and what is left is held for review.
    const exhausted = receipt.attempts > MAX_COMMIT_ATTEMPTS;
    const runBatch = (batch: typeof eligible) =>
      this.longTxDb.$transaction(
        async (tx) => {
          await lockAccountCurrency(tx, userId);
          const lease = await tx.importReceipt.updateMany({
            where: this.heldByMe(receiptId, S.importing),
            data: { leaseExpiresAt: new Date(Date.now() + LEASE_MS) },
          });
          if (lease.count !== 1) throw new Error('receipt_lease_lost');
          for (const item of batch) {
            await this.applyItem(
              tx,
              userId,
              linkId,
              receiptId,
              item,
              clockRule,
            );
          }
        },
        { timeout: 60_000 },
      );
    for (
      let i = 0;
      !exhausted && i < eligible.length;
      i += this.config.batchSize
    ) {
      const batch = eligible.slice(i, i + this.config.batchSize);
      try {
        await runBatch(batch);
      } catch (error) {
        if (!isPermanentCommitError(error)) throw error;
        // One bad row must not hold back the rest: apply them one by one and
        // hold only the rows the database refuses.
        for (const item of batch) {
          try {
            await runBatch([item]);
          } catch (itemError) {
            if (!isPermanentCommitError(itemError)) throw itemError;
            this.logger.warn(
              `Import row held after a permanent commit error: ${(itemError as Error).name}`,
            );
            await this.prisma.importItem.updateMany({
              where: { id: item.id, OR: ELIGIBLE_ITEMS },
              data: { disposition: 'held', reasonCode: 'commit_failed' },
            });
          }
        }
      }
    }
    if (exhausted) {
      await this.prisma.importItem.updateMany({
        where: { receiptId, OR: ELIGIBLE_ITEMS },
        data: { disposition: 'held', reasonCode: 'commit_failed' },
      });
    }

    await this.prisma.$transaction(async (tx) => {
      const items = await tx.importItem.findMany({
        where: { receiptId },
        select: { disposition: true, decision: true },
      });
      const counts = countItems(items, {
        scannedRows: report.scannedRows,
        ignored: report.ignored,
      });
      const needsReview =
        counts.held +
          counts.conflict +
          counts.possibleMatch +
          counts.previouslyRemoved >
        0;
      const now = new Date();
      const done = await tx.importReceipt.updateMany({
        where: this.heldByMe(receiptId, S.importing),
        data: {
          status: needsReview ? S.completedWithReview : S.completed,
          lastErrorCode: exhausted ? 'commit_incomplete' : null,
          brokerLinkId: linkId,
          counts: counts as unknown as Prisma.InputJsonValue,
          completedAt: now,
          leaseOwner: null,
          leaseExpiresAt: null,
          version: { increment: 1 },
        },
      });
      if (done.count !== 1) throw new Error('receipt_lease_lost');
      const accepted = Object.fromEntries(
        Object.entries(
          (receipt.symbolMappings ?? {}) as Record<string, string | null>,
        ).filter((e): e is [string, string] => typeof e[1] === 'string'),
      );
      const link = await tx.brokerLink.findUniqueOrThrow({
        where: { id: linkId },
      });
      await tx.brokerLink.update({
        where: { id: linkId },
        data: {
          lastImportAt: now,
          confirmedClockRule: clockRule ?? Prisma.DbNull,
          confirmedSymbolMappings: {
            ...((link.confirmedSymbolMappings ?? {}) as Record<string, string>),
            ...accepted,
          },
        },
      });
    });
    // A graded manual trade whose result the link replaced is graded again;
    // anything left marked is retried by the dispatcher.
    await drainPendingRegrades(this.prisma, this.grading, { receiptId });
    // History-only refresh; never a trade-closed or trade-created event.
    this.gateway.emitHistoryRefresh(userId, { receiptId });
  }

  private async applyItem(
    tx: Prisma.TransactionClient,
    userId: string,
    linkId: string,
    receiptId: string,
    item: {
      id: string;
      disposition: string;
      decision: string | null;
      normalized: unknown;
      candidateTradeId: string | null;
      expectedTradeRevision: Date | null;
      decidedAt: Date | null;
    },
    clockRule: unknown,
  ) {
    const decision = item.decision as Decision | null;
    if (decision === 'skip') {
      await tx.importItem.update({
        where: { id: item.id },
        data: { disposition: 'skipped' },
      });
      return;
    }
    const { n } = item.normalized as StoredTradeRow;
    if (!n.instrument || !n.openedAt || !n.closedAt) {
      await tx.importItem.update({
        where: { id: item.id },
        data: { disposition: 'held', reasonCode: 'not_ready' },
      });
      return;
    }
    const broker = {
      brokerLinkId: linkId,
      brokerExecutionKey: n.executionKey,
      brokerTicket: n.ticket,
      importedAt: new Date(),
      executionFingerprint: n.fingerprint,
      brokerProfit: n.profit,
      brokerCommission: n.commission,
      brokerTax: n.taxes,
      brokerSwap: n.attributedSwap,
      brokerReportCurrency: n.currency,
      brokerProvenance: {
        receiptId,
        brokerSymbol: n.brokerSymbol,
        openBrokerTime: n.openBrokerTime,
        closeBrokerTime: n.closeBrokerTime,
        clockRule,
        exitReason: n.exitReason,
        realizedPips: n.realizedPips,
        swapColumn: n.swapColumn,
        partialClose: n.partialClose,
      } as Prisma.InputJsonValue,
    };
    const exists = await tx.trade.findFirst({
      where: { brokerLinkId: linkId, brokerExecutionKey: n.executionKey },
      select: { id: true, executionFingerprint: true },
    });
    if (exists) {
      const same = exists.executionFingerprint === n.fingerprint;
      await tx.importItem.update({
        where: { id: item.id },
        data: same
          ? { disposition: 'duplicate', reasonCode: 'already_imported' }
          : {
              disposition: 'conflict',
              reasonCode: 'changed_since_last_import',
            },
      });
      return;
    }

    // A deal the trader deleted after this preview was built comes back only
    // with an explicit decision made after that delete (a review that merely
    // carried the decision over does not count). Checked under the
    // same account lock as the delete, so preview and commit cannot disagree.
    const tombstone = await tx.importItem.findFirst({
      where: {
        disposition: 'removed_by_user',
        executionKey: n.executionKey,
        receipt: { userId },
      },
      orderBy: { updatedAt: 'desc' },
      select: { updatedAt: true },
    });
    if (
      tombstone &&
      (decision === null ||
        !item.decidedAt ||
        item.decidedAt.getTime() < tombstone.updatedAt.getTime())
    ) {
      await tx.importItem.update({
        where: { id: item.id },
        data: {
          disposition: 'previously_removed',
          reasonCode: 'removed_by_user',
          decision: null,
        },
      });
      return;
    }

    if (
      item.disposition === 'possible_match' &&
      decision === 'link' &&
      item.candidateTradeId
    ) {
      const target = await tx.trade.findFirst({
        where: {
          id: item.candidateTradeId,
          userId,
          source: 'manual',
          brokerExecutionKey: null,
          NOT: { status: 'open' },
        },
      });
      if (
        !target ||
        target.updatedAt.getTime() !== item.expectedTradeRevision?.getTime() ||
        target.accountCurrency.toUpperCase() !== n.currency.toUpperCase()
      ) {
        await tx.importItem.update({
          where: { id: item.id },
          data: { disposition: 'conflict', reasonCode: 'candidate_changed' },
        });
        return;
      }
      // A neutral close with no evidence provably applied nothing; once it
      // shows a broker win or loss it must say so, or a delete would take it
      // for an unproven legacy settlement.
      // A neutral close that already carries a result may have been settled
      // by the previous release, so it stays unproven.
      const markNotApplied =
        target.settlementState === null &&
        !SETTLING_STATUSES.has(target.status) &&
        SETTLING_STATUSES.has(n.status) &&
        !isUnprovenSettlement(target);
      // An old close that may already be in the balance keeps that on record
      // as unknown evidence before the broker result replaces its P/L, so a
      // later delete still asks for a balance review. Undo restores it.
      const markUnknown =
        target.settlementState === null && isUnprovenSettlement(target);
      const prior = {
        pnl: target.pnl,
        closedPrice: target.closedPrice,
        closedAt: target.closedAt?.toISOString() ?? null,
        status: target.status,
        closedReason: target.closedReason,
        settlementState: target.settlementState,
        rMultiple: target.rMultiple,
      };
      const applied = {
        pnl: Number(n.profit),
        closedPrice: n.exit,
        // The realized R follows the broker exit against the trader's own
        // entry and stop, so grading agrees with the result shown.
        rMultiple: linkedRMultiple(target, n.exit),
        closedAt: n.closedAt,
        brokerExecutionKey: n.executionKey,
        status: n.status,
        closedReason: n.closedReason,
      };
      // Keeps the journal, tags, plan and settlement amounts; the displayed
      // result, status and exit reason follow the broker so badges and
      // outcome stats agree with the P/L. settledPnl and the live balance are
      // never touched (PRD §8.2).
      // Lands only on the revision checked above: a manual edit saved in
      // between makes the row a conflict instead of being overwritten.
      const written = await tx.trade.updateMany({
        where: {
          id: target.id,
          userId,
          source: 'manual',
          brokerExecutionKey: null,
          updatedAt: target.updatedAt,
        },
        data: {
          ...broker,
          pnl: applied.pnl,
          closedPrice: applied.closedPrice,
          closedAt: new Date(applied.closedAt),
          status: applied.status,
          closedReason: applied.closedReason,
          rMultiple: applied.rMultiple,
          ...(markNotApplied && {
            settlementState: SETTLEMENT_STATES.notApplied,
          }),
          ...(markUnknown && {
            settlementState: SETTLEMENT_STATES.legacyUnknown,
          }),
        },
      });
      if (written.count !== 1) {
        await tx.importItem.update({
          where: { id: item.id },
          data: { disposition: 'conflict', reasonCode: 'candidate_changed' },
        });
        return;
      }
      const updated = await tx.trade.findUniqueOrThrow({
        where: { id: target.id },
      });
      await tx.importItem.update({
        where: { id: item.id },
        data: {
          disposition: 'linked',
          tradeId: updated.id,
          priorValues: prior,
          appliedValues: applied,
          expectedTradeRevision: updated.updatedAt,
          // Its grade read the old result: marked in the same transaction.
          regradePending: await hasGrade(tx, userId, updated.id),
        },
      });
      return;
    }

    const created = await tx.trade.create({
      data: {
        userId,
        symbol: n.instrument,
        entry: n.entry,
        lot: n.lot,
        pips: null,
        execution: n.side,
        accountCurrency: n.currency,
        exchangeRate: null,
        rr: null,
        risk: null,
        reward: null,
        tags: [],
        stopLoss: n.stopLoss as unknown as Prisma.InputJsonValue,
        takeProfit: n.takeProfit as unknown as Prisma.InputJsonValue,
        status: n.status,
        createdAt: new Date(n.openedAt),
        closedAt: new Date(n.closedAt),
        closedPrice: n.exit,
        closedReason: n.closedReason,
        pnl: Number(n.profit),
        rMultiple: null,
        // Imported history never touched the live balance (PRD D6).
        settlementState: SETTLEMENT_STATES.notApplied,
        source: IMPORTED_SOURCE,
        ...broker,
      },
    });
    await tx.importItem.update({
      where: { id: item.id },
      data: {
        disposition: 'created',
        tradeId: created.id,
        appliedValues: {
          pnl: Number(n.profit),
          closedPrice: n.exit,
          closedAt: n.closedAt,
        },
        expectedTradeRevision: created.updatedAt,
      },
    });
  }
}
