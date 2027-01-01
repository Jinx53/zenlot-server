import {
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { createHash, randomUUID } from 'node:crypto';
import {
  Prisma,
  PrismaClient,
  importReceipt,
} from '../../prisma/generated/prisma/client';
import { BACKGROUND_PRISMA } from '../prisma/background-prisma';
import { PrismaService } from '../prisma/prisma.service';
import { lockAccountCurrency } from '../risk/account-currency-integrity';
import { isValidClockRule, toUtc } from './domain/clock';
import { MATCH_CURRENCY_DIFFERS, type Decision } from './domain/reconcile';
import {
  classifyRows,
  countItems,
  loadReconcileContext,
  normalizeRow,
  parseClockRule,
  PreviewInputs,
  StoredTradeRow,
} from './import-preview';
import { IMPORT_CONFIG, ReceiptReport } from './import-pipeline.service';
import type { ImportConfig } from './import.config';
import {
  ACTIVE_STATUSES,
  IMPORT_COMMIT_JOB,
  IMPORT_PARSE_JOB,
  IMPORT_QUEUE,
  ImportError,
  RECEIPT_STATUS as S,
  REVIEWABLE_STATUSES,
  importJobId,
} from './import.constants';
import { ImportStorage } from './storage/import-storage';

export interface UploadedReport {
  bytes: Buffer;
  /** True when the stream exceeded the size limit and was cut. */
  truncated: boolean;
}

export interface ReviewInput {
  expectedVersion: number;
  clockRule?: unknown;
  confirmClock?: boolean;
  confirmAccount?: boolean;
  symbolMappings?: Record<string, string | null>;
  decisions?: {
    itemId: string;
    decision: Decision | null;
    candidateRevision?: string;
  }[];
}

const PUBLIC_ITEM_FIELDS = {
  id: true,
  ordinal: true,
  sourceRowNumber: true,
  brokerTicket: true,
  disposition: true,
  decision: true,
  reasonCode: true,
  candidateTradeId: true,
  tradeId: true,
  normalized: true,
  openedAt: true,
  closedAt: true,
} satisfies Prisma.importItemSelect;

const ALLOWED_DECISIONS: Record<string, Decision[]> = {
  ready: ['import', 'skip'],
  possible_match: ['link', 'keep_both', 'skip'],
  previously_removed: ['import', 'skip'],
  held: ['import'], // only partial closes, checked below
};

/** Advisory lock key that serializes import slot reservations globally. */
const IMPORT_CAPACITY_LOCK = 94_000_001;

const sameRevision = (sent: string | undefined, current: Date | null) =>
  !!sent && !!current && new Date(sent).getTime() === current.getTime();

@Injectable()
export class ImportService {
  private readonly logger = new Logger(ImportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: ImportStorage,
    @InjectQueue(IMPORT_QUEUE) private readonly queue: Queue,
    @Inject(IMPORT_CONFIG) private readonly config: ImportConfig,
    // Long transactions skip Accelerate, which rejects any timeout over 15s.
    @Optional()
    @Inject(BACKGROUND_PRISMA)
    private readonly directPrisma?: PrismaClient,
  ) {}

  /** Direct Postgres when available, for transactions longer than 15s. */
  private get longTxDb(): PrismaClient {
    return this.directPrisma ?? this.prisma;
  }

  async capabilities() {
    const storageHealthy = this.config.enabled
      ? await this.storage.healthy()
      : false;
    return {
      apiVersion: 1,
      enabled:
        this.config.enabled && storageHealthy && !!this.config.accountKeySecret,
      commitEnabled: this.config.commitEnabled,
      webEnabled: this.config.webEnabled,
      formats: [
        {
          platform: 'mt4',
          kind: 'desktop_history_report',
          extensions: ['htm', 'html'],
        },
      ],
      maxFileBytes: this.config.maxFileBytes,
      maxRows: this.config.maxRows,
    };
  }

  private async assertUploadsAllowed() {
    if (!this.config.enabled || !this.config.accountKeySecret) {
      throw new ImportError(HttpStatus.FORBIDDEN, 'import_disabled');
    }
    if (!(await this.storage.healthy())) {
      throw new ImportError(
        HttpStatus.SERVICE_UNAVAILABLE,
        'import_storage_unavailable',
      );
    }
  }

  private async owned(
    userId: string,
    receiptId: string,
  ): Promise<importReceipt> {
    const receipt = await this.prisma.importReceipt.findFirst({
      where: { id: receiptId, userId },
    });
    // 404 for unknown and other users' receipts alike.
    if (!receipt)
      throw new ImportError(HttpStatus.NOT_FOUND, 'receipt_not_found');
    return receipt;
  }

  /**
   * POST /import/v1/sessions. Exactly one report per receipt. The same
   * idempotency key with the same file returns the same receipt; with a
   * different file it is refused.
   */
  async createSession(
    userId: string,
    input: {
      surface: 'app' | 'web';
      idempotencyKey: string;
      read: () => Promise<UploadedReport>;
    },
  ) {
    await this.assertUploadsAllowed();
    const replay = await this.prisma.importReceipt.findUnique({
      where: {
        userId_idempotencyKey: { userId, idempotencyKey: input.idempotencyKey },
      },
    });
    if (replay) return this.replay(replay, await input.read());

    // The upload slot is reserved atomically: the per-user lock (the same
    // user-row lock as settlement) keeps one active import per trader and the
    // hourly limit exact; the global lock keeps the queue capacity exact. The
    // object key is stored with the receipt before any byte is written, so a
    // stopped upload always leaves a reference cleanup can delete.
    const storageKey = `imports/${randomUUID()}`;
    let receipt: importReceipt;
    try {
      const reserved = await this.prisma.$transaction(async (tx) => {
        await lockAccountCurrency(tx, userId);
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${IMPORT_CAPACITY_LOCK})`;
        const raced = await tx.importReceipt.findUnique({
          where: {
            userId_idempotencyKey: {
              userId,
              idempotencyKey: input.idempotencyKey,
            },
          },
        });
        if (raced) return { replay: raced };
        const hourAgo = new Date(Date.now() - 3_600_000);
        const [active, recent, queued] = await Promise.all([
          tx.importReceipt.count({
            where: { userId, status: { in: ACTIVE_STATUSES } },
          }),
          tx.importReceipt.count({
            where: { userId, createdAt: { gte: hourAgo } },
          }),
          tx.importReceipt.count({
            where: { status: { in: [S.uploading, S.queued, S.parsing] } },
          }),
        ]);
        if (active > 0)
          throw new ImportError(HttpStatus.CONFLICT, 'import_in_progress');
        if (recent >= this.config.uploadsPerHour) {
          throw new ImportError(
            HttpStatus.TOO_MANY_REQUESTS,
            'import_rate_limited',
            { retryAfterSeconds: 3600 },
          );
        }
        if (queued >= this.config.maxQueuedReceipts) {
          throw new ImportError(
            HttpStatus.TOO_MANY_REQUESTS,
            'import_capacity',
            { retryAfterSeconds: 120 },
          );
        }
        const created = await tx.importReceipt.create({
          data: {
            userId,
            surface: input.surface,
            status: S.uploading,
            idempotencyKey: input.idempotencyKey,
            storageKey,
            expiresAt: new Date(Date.now() + this.config.uploadTtlMs),
          },
        });
        return { created };
      });
      if (reserved.replay)
        return this.replay(reserved.replay, await input.read());
      receipt = reserved.created;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const raced = await this.prisma.importReceipt.findUniqueOrThrow({
          where: {
            userId_idempotencyKey: {
              userId,
              idempotencyKey: input.idempotencyKey,
            },
          },
        });
        return this.replay(raced, await input.read());
      }
      throw error;
    }

    let upload: UploadedReport;
    try {
      upload = await input.read();
    } catch {
      await this.markUploadFailed(receipt.id, 'upload_interrupted');
      throw new ImportError(HttpStatus.BAD_REQUEST, 'upload_interrupted');
    }
    if (upload.truncated || upload.bytes.length > this.config.maxFileBytes) {
      await this.markUploadFailed(receipt.id, 'file_too_large');
      throw new ImportError(HttpStatus.PAYLOAD_TOO_LARGE, 'file_too_large', {
        maxFileBytes: this.config.maxFileBytes,
      });
    }
    if (upload.bytes.length === 0) {
      await this.markUploadFailed(receipt.id, 'empty_file');
      throw new ImportError(HttpStatus.BAD_REQUEST, 'empty_file');
    }
    try {
      await this.storage.put(storageKey, upload.bytes);
    } catch {
      // The PUT may have stored the object anyway: the receipt keeps its key,
      // so cleanup deletes whatever is there.
      await this.markUploadFailed(receipt.id, 'import_storage_unavailable');
      throw new ImportError(
        HttpStatus.SERVICE_UNAVAILABLE,
        'import_storage_unavailable',
      );
    }
    // Only an upload still in progress moves on: a receipt cancelled or
    // expired while the file was read or stored stays as it is.
    const moved = await this.prisma.importReceipt.updateMany({
      where: { id: receipt.id, status: S.uploading },
      data: {
        status: S.queued,
        storageKey,
        bytes: upload.bytes.length,
        fileDigest: createHash('sha256').update(upload.bytes).digest('hex'),
        expiresAt: new Date(Date.now() + this.config.previewTtlMs),
        version: { increment: 1 },
      },
    });
    const queuedReceipt = await this.prisma.importReceipt.findUniqueOrThrow({
      where: { id: receipt.id },
    });
    if (moved.count !== 1) {
      // The receipt was cancelled or expired while the file was stored, and
      // that path may already have dropped the key. Delete the object now;
      // if that fails, put the key back (never the status) so cleanup retries.
      const deleted = await this.storage
        .delete(storageKey)
        .then(() => true)
        .catch((error: unknown) => {
          this.logger.warn(
            `Could not delete an upload for a stopped receipt: ${String(error)}`,
          );
          return false;
        });
      if (deleted) {
        await this.prisma.importReceipt.updateMany({
          where: { id: receipt.id, storageKey },
          data: { storageKey: null, storageDeletedAt: new Date() },
        });
      } else {
        await this.prisma.importReceipt.updateMany({
          where: { id: receipt.id, storageKey: null },
          data: { storageKey, storageDeletedAt: null },
        });
      }
      return this.view(
        await this.prisma.importReceipt.findUniqueOrThrow({
          where: { id: receipt.id },
        }),
      );
    }
    await this.enqueue(IMPORT_PARSE_JOB, queuedReceipt.id);
    return this.view(queuedReceipt);
  }

  private async replay(receipt: importReceipt, upload: UploadedReport) {
    const digest = createHash('sha256').update(upload.bytes).digest('hex');
    if (receipt.fileDigest && receipt.fileDigest !== digest) {
      throw new ImportError(HttpStatus.CONFLICT, 'idempotency_key_reused');
    }
    return this.view(receipt);
  }

  private async markUploadFailed(receiptId: string, code: string) {
    await this.prisma.importReceipt.updateMany({
      where: { id: receiptId, status: S.uploading },
      data: {
        status: S.failedTerminal,
        lastErrorCode: code,
        version: { increment: 1 },
      },
    });
  }

  /** Deterministic job ids: a repeated dispatch never queues the work twice. */
  async enqueue(job: string, receiptId: string) {
    try {
      await this.queue.add(
        job,
        { receiptId },
        {
          jobId: importJobId(receiptId, job),
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
        },
      );
    } catch (error) {
      // Postgres stays authoritative; the dispatcher re-queues it.
      this.logger.warn(
        `Queue unavailable for ${job} of ${receiptId}: ${(error as Error).name}`,
      );
    }
  }

  async getSession(userId: string, receiptId: string) {
    const receipt = await this.owned(userId, receiptId);
    const items = await this.prisma.importItem.findMany({
      where: { receiptId, normalized: { not: Prisma.DbNull } },
      orderBy: { ordinal: 'asc' },
      select: { normalized: true, disposition: true },
    });
    const mappings = (receipt.symbolMappings ?? {}) as Record<
      string,
      string | null
    >;
    const symbols = new Map<
      string,
      {
        brokerSymbol: string;
        instrument: string | null;
        status: string;
        decision: string | null | undefined;
        trades: number;
      }
    >();
    // Examples for the clock check: ready rows first, then any other row
    // with times the rule converts (matches, duplicates, conflicts), so a
    // report with nothing new still shows real broker and local times.
    const samples: unknown[] = [];
    const extra: unknown[] = [];
    const sampleOf = (n: StoredTradeRow['n']) => ({
      ticket: n.ticket,
      symbol: n.instrument,
      side: n.side,
      openBrokerTime: n.openBrokerTime,
      closeBrokerTime: n.closeBrokerTime,
      openedAt: n.openedAt,
      closedAt: n.closedAt,
      profit: n.profit,
      currency: n.currency,
    });
    for (const item of items) {
      const { n } = item.normalized as unknown as StoredTradeRow;
      const entry = symbols.get(n.brokerSymbol) ?? {
        brokerSymbol: n.brokerSymbol,
        instrument: n.instrument,
        status: n.symbolStatus,
        decision: mappings[n.brokerSymbol],
        trades: 0,
      };
      entry.trades++;
      symbols.set(n.brokerSymbol, entry);
      if (samples.length < 5 && item.disposition === 'ready') {
        samples.push(sampleOf(n));
      } else if (
        extra.length < 5 &&
        item.disposition !== 'ready' &&
        (n.openedAt || !receipt.clockRule)
      ) {
        extra.push(sampleOf(n));
      }
    }
    samples.push(...extra.slice(0, Math.max(0, 5 - samples.length)));
    return {
      ...this.view(receipt),
      symbols: [...symbols.values()].sort((a, b) =>
        a.brokerSymbol.localeCompare(b.brokerSymbol),
      ),
      samples,
    };
  }

  async listItems(
    userId: string,
    receiptId: string,
    query: { disposition?: string; cursor?: string; limit?: number },
  ) {
    await this.owned(userId, receiptId);
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 100);
    const after = query.cursor
      ? Number(Buffer.from(query.cursor, 'base64url').toString())
      : -1;
    if (!Number.isInteger(after))
      throw new ImportError(HttpStatus.BAD_REQUEST, 'invalid_cursor');
    const dispositions = query.disposition?.split(',').filter(Boolean);
    const rows = await this.prisma.importItem.findMany({
      where: {
        receiptId,
        ordinal: { gt: after },
        ...(dispositions?.length ? { disposition: { in: dispositions } } : {}),
      },
      orderBy: { ordinal: 'asc' },
      take: limit + 1,
      select: PUBLIC_ITEM_FIELDS,
    });
    const page = rows.slice(0, limit);
    const candidates = await this.prisma.trade.findMany({
      where: {
        userId,
        id: {
          in: page
            .map((r) => r.candidateTradeId)
            .filter((x): x is string => !!x),
        },
      },
      select: {
        id: true,
        symbol: true,
        execution: true,
        lot: true,
        entry: true,
        closedPrice: true,
        createdAt: true,
        closedAt: true,
        pnl: true,
        status: true,
        accountCurrency: true,
        updatedAt: true,
      },
    });
    // `revision` is what a link decision sends back, so the approval names
    // the version of the trade the trader looked at.
    const byId = new Map(
      candidates.map(({ updatedAt, ...c }) => [
        c.id,
        { ...c, revision: updatedAt.toISOString() },
      ]),
    );
    return {
      items: page.map((r) => {
        const stored = r.normalized as StoredTradeRow | null;
        return {
          id: r.id,
          ordinal: r.ordinal,
          rowNumber: r.sourceRowNumber,
          ticket: r.brokerTicket,
          disposition: r.disposition,
          decision: r.decision,
          reasonCode: r.reasonCode,
          tradeId: r.tradeId,
          trade: stored?.n ?? null,
          candidate: r.candidateTradeId
            ? (byId.get(r.candidateTradeId) ?? null)
            : null,
        };
      }),
      nextCursor:
        rows.length > limit
          ? Buffer.from(String(page[page.length - 1].ordinal)).toString(
              'base64url',
            )
          : null,
    };
  }

  /**
   * PATCH /sessions/:id/review: clock rule, symbol decisions, account link
   * confirmation and per-row choices. Recomputes the preview atomically and
   * bumps the version; a stale expectedVersion gets 409.
   */
  async review(userId: string, receiptId: string, input: ReviewInput) {
    const receipt = await this.owned(userId, receiptId);
    if (
      !REVIEWABLE_STATUSES.includes(
        receipt.status as (typeof REVIEWABLE_STATUSES)[number],
      )
    ) {
      throw new ImportError(HttpStatus.CONFLICT, 'receipt_not_reviewable', {
        status: receipt.status,
      });
    }
    if (receipt.version !== input.expectedVersion) {
      throw new ImportError(HttpStatus.CONFLICT, 'stale_preview', {
        version: receipt.version,
      });
    }
    if (input.clockRule !== undefined && !isValidClockRule(input.clockRule)) {
      throw new ImportError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'invalid_clock_rule',
      );
    }
    for (const value of Object.values(input.symbolMappings ?? {})) {
      if (value !== null && !/^[A-Z]{6}$/.test(value)) {
        throw new ImportError(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'invalid_symbol_mapping',
        );
      }
    }
    const report = receipt.report as unknown as ReceiptReport;
    const clockRule =
      input.clockRule !== undefined
        ? parseClockRule(input.clockRule)
        : parseClockRule(receipt.clockRule);
    const clockConfirmed =
      input.clockRule !== undefined || input.confirmClock === false
        ? input.confirmClock === true
        : report.clockConfirmed || input.confirmClock === true;
    if (clockConfirmed && !clockRule) {
      throw new ImportError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'clock_rule_required',
      );
    }
    // Confirming a clock means comparing real times: at least one row of the
    // report has to convert under the rule, whatever its disposition.
    if (input.confirmClock === true && clockRule) {
      const rows = await this.prisma.importItem.findMany({
        where: { receiptId, normalized: { not: Prisma.DbNull } },
        select: { normalized: true },
        orderBy: { ordinal: 'asc' },
        take: 200,
      });
      const comparable = rows.some(
        (r) =>
          toUtc(
            (r.normalized as unknown as StoredTradeRow).n.openBrokerTime,
            clockRule,
          ).ok,
      );
      if (!comparable) {
        throw new ImportError(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'clock_sample_unavailable',
        );
      }
    }
    const symbolMappings = {
      ...((receipt.symbolMappings ?? {}) as Record<string, string | null>),
      ...(input.symbolMappings ?? {}),
    };

    await this.longTxDb.$transaction(
      async (tx) => {
        const bumped = await tx.importReceipt.updateMany({
          where: {
            id: receiptId,
            userId,
            version: input.expectedVersion,
            status: { in: REVIEWABLE_STATUSES },
          },
          data: {
            version: { increment: 1 },
            clockRule: clockRule ?? Prisma.DbNull,
            symbolMappings,
            accountConfirmed: input.confirmAccount ?? receipt.accountConfirmed,
            report: {
              ...report,
              clockConfirmed,
            } as unknown as Prisma.InputJsonValue,
          },
        });
        if (bumped.count !== 1)
          throw new ImportError(HttpStatus.CONFLICT, 'stale_preview');

        const items = await tx.importItem.findMany({
          where: { receiptId, normalized: { not: Prisma.DbNull } },
          orderBy: { ordinal: 'asc' },
        });
        const now = new Date();
        /** Decisions sent in this request, with the candidate revision a link names. */
        const freshDecisions = new Map<string, string | undefined>();
        const decisions = new Map(
          items.map((i) => [i.id, i.decision as Decision | null]),
        );
        for (const d of input.decisions ?? []) {
          const item = items.find((i) => i.id === d.itemId);
          if (!item)
            throw new ImportError(
              HttpStatus.UNPROCESSABLE_ENTITY,
              'unknown_item',
              { itemId: d.itemId },
            );
          if (
            [
              'created',
              'linked',
              'skipped',
              'undone',
              'undo_conflict',
              'removed_by_user',
            ].includes(item.disposition)
          ) {
            throw new ImportError(HttpStatus.CONFLICT, 'item_already_applied', {
              itemId: d.itemId,
            });
          }
          if (d.decision !== null) {
            const allowed = ALLOWED_DECISIONS[item.disposition] ?? [];
            const partial = item.reasonCode === 'partial_close';
            if (
              !allowed.includes(d.decision) ||
              (item.disposition === 'held' && !partial) ||
              (d.decision === 'link' &&
                item.reasonCode === MATCH_CURRENCY_DIFFERS)
            ) {
              throw new ImportError(
                HttpStatus.UNPROCESSABLE_ENTITY,
                'decision_not_allowed',
                { itemId: d.itemId },
              );
            }
          }
          decisions.set(item.id, d.decision);
          freshDecisions.set(item.id, d.candidateRevision);
        }
        const open = items.filter(
          (i) =>
            ![
              'created',
              'linked',
              'skipped',
              'undone',
              'undo_conflict',
              'removed_by_user',
            ].includes(i.disposition),
        );
        const inputs: PreviewInputs = {
          userId,
          brokerLinkId: report.blockers.includes('account_mismatch')
            ? null
            : receipt.brokerLinkId,
          currency: report.currency,
          clockRule,
          symbolMappings,
          attributedSwaps: report.attributedSwaps,
        };
        const rows = open.map((i) => ({
          item: i,
          n: normalizeRow(
            (i.normalized as unknown as StoredTradeRow).raw,
            inputs,
          ),
        }));
        const ctx = await loadReconcileContext(
          tx,
          inputs,
          rows.map((r) => r.n),
        );
        const classes = classifyRows(
          rows.map((r) => ({
            n: r.n,
            decision: decisions.get(r.item.id) ?? null,
          })),
          ctx,
        );
        for (let i = 0; i < rows.length; i++) {
          const { item, n } = rows[i];
          const c = classes[i];
          const decision = decisions.get(item.id) ?? null;
          // A decision only survives while it still fits the row's state.
          // A link approval names one manual trade: if the candidate changed
          // (new clock rule, trade deleted), the new target needs approval.
          // A link carried over from an earlier review also names the trade
          // as it was then: once the trader edits that trade, the edited
          // version needs its own approval. A link chosen in this request
          // approves the trade as it is now.
          const decidedNow = freshDecisions.has(item.id);
          // A link sent now must name the revision it was shown: if the trade
          // changed since, the trader reloads and approves what is there now.
          if (
            decidedNow &&
            decision === 'link' &&
            c.candidateTradeId === item.candidateTradeId &&
            !sameRevision(freshDecisions.get(item.id), c.expectedTradeRevision)
          ) {
            throw new ImportError(HttpStatus.CONFLICT, 'candidate_changed', {
              itemId: item.id,
            });
          }
          const linkTargetChanged =
            decision === 'link' &&
            (c.candidateTradeId !== item.candidateTradeId ||
              c.reasonCode === MATCH_CURRENCY_DIFFERS ||
              (!decidedNow &&
                c.expectedTradeRevision?.getTime() !==
                  item.expectedTradeRevision?.getTime()));
          // An approved partial close or re-import that now resembles a
          // manual trade keeps its approval while the trader decides the match
          // ('import' is never chosen on a possible match directly).
          const approvalPending =
            decision === 'import' && c.disposition === 'possible_match';
          const kept =
            decision &&
            !linkTargetChanged &&
            (approvalPending ||
              (ALLOWED_DECISIONS[c.disposition]?.includes(decision) ?? false))
              ? decision
              : null;
          await tx.importItem.update({
            where: { id: item.id },
            data: {
              normalized: {
                raw: (item.normalized as unknown as StoredTradeRow).raw,
                n,
              } as unknown as Prisma.InputJsonValue,
              fingerprint: n.fingerprint,
              disposition: c.disposition,
              reasonCode: c.reasonCode,
              candidateTradeId: c.candidateTradeId,
              expectedTradeRevision: c.expectedTradeRevision,
              // An approved partial close or re-import keeps its 'import'
              // decision, so later reviews do not quietly hold it again.
              decision: kept,
              // Only an explicit choice in this request dates the decision.
              decidedAt:
                kept === null ? null : decidedNow ? now : item.decidedAt,
              openedAt: n.openedAt ? new Date(n.openedAt) : null,
              closedAt: n.closedAt ? new Date(n.closedAt) : null,
            },
          });
        }
        const all = await tx.importItem.findMany({
          where: { receiptId },
          select: { disposition: true, decision: true },
        });
        await tx.importReceipt.update({
          where: { id: receiptId },
          data: {
            counts: countItems(all, {
              scannedRows: report.scannedRows,
              ignored: report.ignored,
            }) as unknown as Prisma.InputJsonValue,
          },
        });
      },
      { timeout: 60_000 },
    );
    return this.getSession(userId, receiptId);
  }

  /** POST /sessions/:id/confirm. Nothing is written to History before this. */
  async confirm(userId: string, receiptId: string, expectedVersion: number) {
    if (!this.config.commitEnabled)
      throw new ImportError(HttpStatus.FORBIDDEN, 'import_commit_disabled');
    const receipt = await this.owned(userId, receiptId);
    // A retried confirm returns the same receipt, even after the worker has
    // finished and bumped the version again.
    if (
      receipt.confirmedFromVersion === expectedVersion &&
      receipt.version > expectedVersion
    ) {
      return this.view(receipt);
    }
    if (
      !REVIEWABLE_STATUSES.includes(
        receipt.status as (typeof REVIEWABLE_STATUSES)[number],
      )
    ) {
      throw new ImportError(HttpStatus.CONFLICT, 'receipt_not_confirmable', {
        status: receipt.status,
      });
    }
    if (receipt.version !== expectedVersion) {
      throw new ImportError(HttpStatus.CONFLICT, 'stale_preview', {
        version: receipt.version,
      });
    }
    const report = receipt.report as unknown as ReceiptReport;
    if (report.blockers.length) {
      throw new ImportError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        report.blockers[0],
        { blockers: report.blockers },
      );
    }
    if (!report.clockConfirmed || !parseClockRule(receipt.clockRule)) {
      throw new ImportError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'clock_confirmation_required',
      );
    }
    if (!receipt.brokerLinkId && !receipt.accountConfirmed) {
      throw new ImportError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'account_confirmation_required',
      );
    }
    const { count } = await this.prisma.importReceipt.updateMany({
      where: {
        id: receiptId,
        userId,
        version: expectedVersion,
        status: { in: REVIEWABLE_STATUSES },
      },
      data: {
        status: S.confirming,
        confirmedAt: new Date(),
        confirmedFromVersion: expectedVersion,
        // Commit retries count from the confirmation.
        attempts: 0,
        version: { increment: 1 },
      },
    });
    if (count !== 1)
      throw new ImportError(HttpStatus.CONFLICT, 'stale_preview');
    await this.enqueue(IMPORT_COMMIT_JOB, receiptId);
    return this.getSession(userId, receiptId);
  }

  /** POST /sessions/:id/cancel: only before the commit claims the receipt. */
  async cancel(userId: string, receiptId: string) {
    const receipt = await this.owned(userId, receiptId);
    if (receipt.status === S.cancelled) return this.view(receipt);
    const { count } = await this.prisma.importReceipt.updateMany({
      where: {
        id: receiptId,
        userId,
        status: {
          in: [S.uploading, S.queued, S.failedRetryable, S.previewReady],
        },
      },
      data: {
        status: S.cancelled,
        version: { increment: 1 },
        leaseOwner: null,
        leaseExpiresAt: null,
      },
    });
    if (count !== 1)
      throw new ImportError(HttpStatus.CONFLICT, 'receipt_not_cancellable', {
        status: receipt.status,
      });
    await this.prisma.importItem.deleteMany({ where: { receiptId } });
    // While the report is still being stored, its PUT may land after this
    // delete: keep the key so the upload path or cleanup removes the object.
    if (receipt.storageKey && receipt.status !== S.uploading) {
      // Forget the file only once it is gone; otherwise cleanup keeps the
      // reference and tries again.
      const deleted = await this.storage
        .delete(receipt.storageKey)
        .then(() => true)
        .catch((error: unknown) => {
          this.logger.warn(
            `Could not delete a cancelled upload: ${String(error)}`,
          );
          return false;
        });
      if (deleted) {
        await this.prisma.importReceipt.update({
          where: { id: receiptId },
          data: { storageKey: null, storageDeletedAt: new Date() },
        });
      }
    }
    return this.getSession(userId, receiptId);
  }

  async listReceipts(
    userId: string,
    query: { cursor?: string; limit?: number },
  ) {
    const limit = Math.min(Math.max(query.limit ?? 20, 1), 100);
    let cursorWhere: Prisma.importReceiptWhereInput = {};
    if (query.cursor) {
      const [at, id] = Buffer.from(query.cursor, 'base64url')
        .toString()
        .split('|');
      const date = new Date(at);
      if (!id || Number.isNaN(date.getTime()))
        throw new ImportError(HttpStatus.BAD_REQUEST, 'invalid_cursor');
      cursorWhere = {
        OR: [{ createdAt: { lt: date } }, { createdAt: date, id: { lt: id } }],
      };
    }
    const rows = await this.prisma.importReceipt.findMany({
      where: { userId, status: { notIn: [S.uploading] }, ...cursorWhere },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      receipts: page.map((r) => this.view(r)),
      nextCursor:
        rows.length > limit && last
          ? Buffer.from(`${last.createdAt.toISOString()}|${last.id}`).toString(
              'base64url',
            )
          : null,
    };
  }

  view(r: importReceipt) {
    const report = r.report as unknown as ReceiptReport | null;
    const reviewable = REVIEWABLE_STATUSES.includes(
      r.status as (typeof REVIEWABLE_STATUSES)[number],
    );
    return {
      receiptId: r.id,
      status: r.status,
      version: r.version,
      surface: r.surface,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
      confirmedAt: r.confirmedAt,
      completedAt: r.completedAt,
      undoneAt: r.undoneAt,
      errorCode: r.lastErrorCode,
      counts: r.counts,
      report: report
        ? {
            maskedAccount: report.maskedAccount,
            currency: report.currency,
            broker: report.company,
            totals: report.totals,
            blockers: report.blockers,
            warnings: report.warnings,
            ignored: report.ignored,
          }
        : null,
      clockRule: r.clockRule,
      clockConfirmed: report?.clockConfirmed ?? false,
      symbolMappings: r.symbolMappings,
      accountConfirmed: r.accountConfirmed || !!r.brokerLinkId,
      capabilities: {
        canReview: reviewable,
        canConfirm:
          reviewable &&
          this.config.commitEnabled &&
          !!report &&
          report.blockers.length === 0,
        canCancel: [
          S.uploading,
          S.queued,
          S.failedRetryable,
          S.previewReady,
        ].includes(r.status as never),
        canUndo: [
          S.completed,
          S.completedWithReview,
          S.partiallyUndone,
        ].includes(r.status as never),
      },
    };
  }
}
