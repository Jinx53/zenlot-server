import { InjectQueue } from '@nestjs/bullmq';
import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { Queue } from 'bullmq';
import {
  hasTradeOwnedNote,
  READY_ATTACHMENT_COUNT,
  TRADE_HAS_OWN_CONTENT,
} from '../attachments/attachment-projections';
import type { Prisma } from '../../prisma/generated/prisma/client';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  resolveSupportedLanguage,
  type SupportedLanguage,
} from '../utils/locale.util';
import type { CreateReportExportDto } from './dto/export.dto';
import {
  EXPORT_LINK_TTL_MS,
  exportConfigured,
  type ExportConfig,
} from './export.config';
import {
  ACTIVE_EXPORT_STATUSES,
  CLOSED_TRADE_STATUSES,
  EXPORT_EXPIRE_JOB,
  EXPORT_GENERATE_JOB,
  EXPORT_QUEUE,
  EXPORT_REPORTS,
  EXPORT_STATUS as S,
  ExportError,
  exportJobId,
  type ExportReport,
} from './export.constants';
import { signExportToken, verifyExportToken } from './export-token';
import { ExportStorage, exportObjectKey } from './storage/export-storage';
import { buildWorkbook } from './workbook/build-workbook';
import { noteText } from './workbook/editor-text';
import {
  analyticsRowCount,
  buildAnalytics,
  buildCalendarRows,
  tradeNoteAsJournal,
  type ExportJournal,
  type ExportTrade,
} from './workbook/report-data';
import { SHEET_STRINGS } from './workbook/sheet-strings';
import {
  addDays,
  daysInclusive,
  isCalendarDate,
  resolveTimeZone,
  startOfLocalDay,
  todayIn,
} from './workbook/zoned-time';

export const EXPORT_CONFIG = Symbol('EXPORT_CONFIG');

/** An export left queued or generating this long is treated as failed. */
const STUCK_AFTER_MS = 30 * 60_000;
/** Rows are kept a while after expiry so old links can say they expired. */
const KEEP_ROWS_MS = 30 * 24 * 3_600_000;

type Range = { from: string; to: string };

export type RowCounts = Partial<Record<ExportReport, number>>;

export type DownloadOutcome =
  | { kind: 'redirect'; url: string }
  | { kind: 'file'; bytes: Buffer; filename: string }
  | {
      kind: 'page';
      page: 'expired' | 'invalid' | 'unavailable';
      language: string | null;
    };

const TRADE_SELECT = {
  id: true,
  createdAt: true,
  closedAt: true,
  symbol: true,
  execution: true,
  lot: true,
  entry: true,
  stopLoss: true,
  takeProfit: true,
  closedPrice: true,
  status: true,
  pips: true,
  rr: true,
  pnl: true,
  accountCurrency: true,
  source: true,
  tags: true,
  plainText: true,
  reflectionPlainText: true,
} as const;

/** A trade's own note or reflection, which the app lists as a journal entry. */
const TRADE_NOTE_SELECT = {
  id: true,
  createdAt: true,
  updatedAt: true,
  symbol: true,
  tags: true,
  journalIsFavorite: true,
  plainText: true,
  editorState: true,
  reflection: true,
  reflectionPlainText: true,
  reflectedAt: true,
  ...READY_ATTACHMENT_COUNT,
} satisfies Prisma.tradeSelect;

type TradeNoteRow = Prisma.tradeGetPayload<{
  select: typeof TRADE_NOTE_SELECT;
}>;

const JOURNAL_SELECT = {
  id: true,
  createdAt: true,
  updatedAt: true,
  symbol: true,
  title: true,
  tradeId: true,
  tags: true,
  isFavorite: true,
  isPinned: true,
  isArchived: true,
  plainText: true,
} as const;

/** Rows whose rich text is read per query, when their plain text is blank. */
const RICH_TEXT_BATCH = 500;

const isBlank = (value: string | null | undefined) => !value?.trim();

function batches<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

export const exportFilename = (range: Range) =>
  `zenlot-report-${range.from}-to-${range.to}.xlsx`;

/**
 * Excel report export (SCRUM-101). A request is checked and queued here; a
 * worker builds the .xlsx, stores it privately in R2 for 24 hours and emails
 * a signed link to the account's verified address only. The link resolves
 * here to a short-lived storage URL, or to a page offering a new export.
 */
@Injectable()
export class ExportService {
  private readonly logger = new Logger(ExportService.name);
  private health: { ok: boolean; at: number } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: ExportStorage,
    private readonly email: EmailService,
    @InjectQueue(EXPORT_QUEUE) private readonly queue: Queue,
    @Inject(EXPORT_CONFIG) private readonly config: ExportConfig,
  ) {}

  private async storageHealthy(): Promise<boolean> {
    const now = Date.now();
    if (this.health && now - this.health.at < 60_000) return this.health.ok;
    const ok = await this.storage.healthy();
    this.health = { ok, at: now };
    return ok;
  }

  async capabilities() {
    const enabled =
      exportConfigured(this.config) && (await this.storageHealthy());
    return {
      enabled,
      reports: EXPORT_REPORTS,
      maxRows: this.config.maxRows,
      maxRangeDays: this.config.maxRangeDays,
      linkHours: EXPORT_LINK_TTL_MS / 3_600_000,
      requestsPerHour: this.config.requestsPerHour,
    };
  }

  private assertEnabled() {
    if (!exportConfigured(this.config)) {
      throw new ExportError(HttpStatus.SERVICE_UNAVAILABLE, 'export_disabled');
    }
  }

  /** Local-day bounds of the range in the profile timezone, end exclusive. */
  private bounds(range: Range, zone: string) {
    return {
      gte: startOfLocalDay(range.from, zone),
      lt: startOfLocalDay(addDays(range.to, 1), zone),
    };
  }

  /**
   * Rows each chosen sheet would hold. Trade history lists trades opened or
   * closed in the range; the calendar has at most one row per day with a
   * close (per currency, which almost always means one).
   */
  async countRows(
    userId: string,
    reports: ExportReport[],
    range: Range,
    zone: string,
  ): Promise<RowCounts> {
    const window = this.bounds(range, zone);
    const counts: RowCounts = {};
    const needsClosed =
      reports.includes('calendar') || reports.includes('analytics');
    const [trades, journals, tradeNotes, closed] = await Promise.all([
      reports.includes('trade_history')
        ? this.prisma.trade.count({
            where: {
              userId,
              OR: [{ createdAt: window }, { closedAt: window }],
            },
          })
        : 0,
      reports.includes('journal')
        ? this.prisma.journal.count({ where: { userId, createdAt: window } })
        : 0,
      // An upper bound: trades whose only content is an empty editor drop out.
      reports.includes('journal')
        ? this.prisma.trade.count({
            where: { userId, createdAt: window, ...TRADE_HAS_OWN_CONTENT },
          })
        : 0,
      needsClosed
        ? this.prisma.trade.count({
            where: {
              userId,
              status: { in: CLOSED_TRADE_STATUSES },
              closedAt: window,
            },
          })
        : 0,
    ]);
    if (reports.includes('trade_history')) counts.trade_history = trades;
    if (reports.includes('journal')) counts.journal = journals + tradeNotes;
    if (reports.includes('calendar')) {
      counts.calendar = Math.min(closed, daysInclusive(range.from, range.to));
    }
    // Analytics is a summary: a couple of rows per currency and symbol.
    if (reports.includes('analytics')) counts.analytics = Math.min(closed, 200);
    return counts;
  }

  /**
   * How to get under the cap: the share of the range that fits, as a number
   * of days, and the largest sheet, which is usually the one to leave out.
   */
  private tooLarge(counts: RowCounts, range: Range) {
    const totalRows = Object.values(counts).reduce((a, b) => a + (b ?? 0), 0);
    const days = daysInclusive(range.from, range.to);
    const suggestedDays = Math.max(
      1,
      Math.floor((days * this.config.maxRows) / Math.max(totalRows, 1)),
    );
    const largestReport = (
      Object.entries(counts) as [ExportReport, number][]
    ).sort(([, a], [, b]) => b - a)[0]?.[0];
    return {
      totalRows,
      maxRows: this.config.maxRows,
      rowsByReport: counts,
      suggestedDays: suggestedDays < days ? suggestedDays : null,
      largestReport: largestReport ?? null,
    };
  }

  async request(userId: string, dto: CreateReportExportDto) {
    this.assertEnabled();
    if (!(await this.storageHealthy())) {
      throw new ExportError(
        HttpStatus.SERVICE_UNAVAILABLE,
        'export_unavailable',
        { retryAfterSeconds: 300 },
      );
    }
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        email: true,
        emailVerified: true,
        timezone: true,
        language: true,
        deletedAt: true,
      },
    });
    if (!user || user.deletedAt) {
      throw new ExportError(HttpStatus.FORBIDDEN, 'export_not_allowed');
    }
    if (!user.emailVerified) {
      throw new ExportError(HttpStatus.FORBIDDEN, 'export_email_not_verified');
    }
    const zone = resolveTimeZone(user.timezone);
    const range = { from: dto.from, to: dto.to };
    if (!isCalendarDate(range.from) || !isCalendarDate(range.to)) {
      throw new ExportError(HttpStatus.BAD_REQUEST, 'export_range_invalid');
    }
    const today = todayIn(zone);
    if (range.from > range.to) {
      throw new ExportError(HttpStatus.BAD_REQUEST, 'export_range_invalid');
    }
    if (range.from > today) {
      throw new ExportError(HttpStatus.BAD_REQUEST, 'export_range_in_future');
    }
    if (range.to > today) range.to = today;
    if (daysInclusive(range.from, range.to) > this.config.maxRangeDays) {
      throw new ExportError(HttpStatus.BAD_REQUEST, 'export_range_too_long', {
        maxRangeDays: this.config.maxRangeDays,
      });
    }
    const reports = EXPORT_REPORTS.filter((r) => dto.reports.includes(r));

    const counts = await this.countRows(userId, reports, range, zone);
    const size = this.tooLarge(counts, range);
    if (size.totalRows > this.config.maxRows) {
      throw new ExportError(
        HttpStatus.PAYLOAD_TOO_LARGE,
        'export_too_large',
        size,
      );
    }

    const created = await this.prisma.$transaction(async (tx) => {
      // One request at a time per user: the row lock orders racing requests.
      await tx.$queryRaw`SELECT "id" FROM "user" WHERE "id" = ${userId} FOR NO KEY UPDATE`;
      const hourAgo = new Date(Date.now() - 3_600_000);
      const [active, recent, queued] = await Promise.all([
        tx.reportExport.count({
          where: { userId, status: { in: ACTIVE_EXPORT_STATUSES } },
        }),
        tx.reportExport.findMany({
          where: { userId, createdAt: { gte: hourAgo } },
          select: { createdAt: true },
          orderBy: { createdAt: 'asc' },
        }),
        tx.reportExport.count({
          where: { status: { in: ACTIVE_EXPORT_STATUSES } },
        }),
      ]);
      if (active > 0) {
        throw new ExportError(HttpStatus.CONFLICT, 'export_in_progress');
      }
      if (recent.length >= this.config.requestsPerHour) {
        const freesAt = recent[0].createdAt.getTime() + 3_600_000;
        throw new ExportError(
          HttpStatus.TOO_MANY_REQUESTS,
          'export_rate_limited',
          {
            retryAfterSeconds: Math.max(
              60,
              Math.ceil((freesAt - Date.now()) / 1000),
            ),
          },
        );
      }
      if (queued >= this.config.maxQueued) {
        throw new ExportError(HttpStatus.TOO_MANY_REQUESTS, 'export_capacity', {
          retryAfterSeconds: 120,
        });
      }
      return tx.reportExport.create({
        data: {
          userId,
          reports,
          fromDate: range.from,
          toDate: range.to,
          timeZone: zone,
          language: resolveSupportedLanguage(user.language),
          status: S.queued,
        },
      });
    });

    try {
      await this.queue.add(
        EXPORT_GENERATE_JOB,
        { exportId: created.id },
        { jobId: exportJobId(created.id, EXPORT_GENERATE_JOB) },
      );
    } catch (error) {
      // No job will ever run this row: release the user's export slot so the
      // next request isn't refused as already in progress.
      Sentry.captureException(error, {
        extra: { exportId: created.id, context: 'ExportService.request' },
      });
      await this.finish(created.id, S.failed, 'export_unavailable');
      throw new ExportError(
        HttpStatus.SERVICE_UNAVAILABLE,
        'export_unavailable',
        { retryAfterSeconds: 60 },
      );
    }
    return this.view(created, user.email);
  }

  private view(
    row: {
      id: string;
      status: string;
      errorCode: string | null;
      reports: string[];
      fromDate: string;
      toDate: string;
      rowCount: number | null;
      createdAt: Date;
      expiresAt: Date | null;
    },
    email: string,
  ) {
    return {
      id: row.id,
      status: row.status,
      errorCode: row.errorCode,
      reports: row.reports,
      from: row.fromDate,
      to: row.toDate,
      rowCount: row.rowCount,
      maxRows: this.config.maxRows,
      // The account's own address: the only place the link can go.
      email,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      linkHours: EXPORT_LINK_TTL_MS / 3_600_000,
    };
  }

  async status(userId: string, exportId: string) {
    const row = await this.prisma.reportExport.findFirst({
      where: { id: exportId, userId },
      include: { user: { select: { email: true } } },
    });
    if (!row) throw new ExportError(HttpStatus.NOT_FOUND, 'export_not_found');
    return this.view(row, row.user.email);
  }

  /** The newest export, so the screen can show one still in progress. */
  async latest(userId: string) {
    const row = await this.prisma.reportExport.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: { user: { select: { email: true } } },
    });
    return row ? this.view(row, row.user.email) : null;
  }

  private async loadData(
    userId: string,
    reports: string[],
    range: Range,
    zone: string,
  ): Promise<{ trades: ExportTrade[]; journals: ExportJournal[] }> {
    const window = this.bounds(range, zone);
    const wantsTrades = reports.some((r) =>
      ['trade_history', 'calendar', 'analytics'].includes(r),
    );
    const wantsJournal = reports.includes('journal');
    const [trades, journals, tradeNotes] = await Promise.all([
      wantsTrades
        ? this.prisma.trade.findMany({
            where: {
              userId,
              OR: [{ createdAt: window }, { closedAt: window }],
            },
            select: TRADE_SELECT,
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          })
        : [],
      wantsJournal
        ? this.prisma.journal.findMany({
            where: { userId, createdAt: window },
            select: JOURNAL_SELECT,
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          })
        : [],
      // Trade notes and reflections show as journal entries in the app too.
      wantsJournal
        ? this.prisma.trade.findMany({
            where: { userId, createdAt: window, ...TRADE_HAS_OWN_CONTENT },
            select: TRADE_NOTE_SELECT,
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          })
        : [],
    ]);
    await this.fillRichText(
      userId,
      reports.includes('trade_history') ? trades : [],
      journals,
    );
    const notes: TradeNoteRow[] = tradeNotes;
    const tradeEntries = notes
      .filter((t) => hasTradeOwnedNote(t) || t._count.attachments > 0)
      .map(tradeNoteAsJournal);
    const allJournals = [...journals, ...tradeEntries].sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
    );
    return { trades, journals: allJournals };
  }

  /**
   * A note, journal or reflection saved with only its rich editor state has
   * no plain text to write. For those rows alone, the rich state is read in
   * small batches and its text used instead, so an export never loads every
   * editor state at once.
   */
  private async fillRichText(
    userId: string,
    trades: Array<ExportTrade & { id: string }>,
    journals: Array<ExportJournal & { id: string }>,
  ): Promise<void> {
    const tradeById = new Map(trades.map((t) => [t.id, t]));
    const tradeIds = trades
      .filter((t) => isBlank(t.plainText) || isBlank(t.reflectionPlainText))
      .map((t) => t.id);
    for (const ids of batches(tradeIds, RICH_TEXT_BATCH)) {
      const rows = await this.prisma.trade.findMany({
        where: {
          userId,
          id: { in: ids },
          OR: [{ editorState: { not: null } }, { reflection: { not: null } }],
        },
        select: { id: true, editorState: true, reflection: true },
      });
      for (const row of rows) {
        const trade = tradeById.get(row.id);
        if (!trade) continue;
        trade.plainText = noteText(trade.plainText, row.editorState);
        trade.reflectionPlainText = noteText(
          trade.reflectionPlainText,
          row.reflection,
        );
      }
    }

    const journalById = new Map(journals.map((j) => [j.id, j]));
    const journalIds = journals
      .filter((j) => isBlank(j.plainText))
      .map((j) => j.id);
    for (const ids of batches(journalIds, RICH_TEXT_BATCH)) {
      const rows = await this.prisma.journal.findMany({
        where: { userId, id: { in: ids }, editorState: { not: null } },
        select: { id: true, editorState: true },
      });
      for (const row of rows) {
        const journal = journalById.get(row.id);
        if (journal)
          journal.plainText = noteText(journal.plainText, row.editorState);
      }
    }
  }

  /**
   * Builds, stores and emails one export. Throws only for a retryable
   * failure while attempts remain; every final outcome is written to the row
   * and, when nothing will arrive, the trader gets an email saying why.
   */
  async generate(exportId: string, finalAttempt: boolean): Promise<void> {
    const claimed = await this.prisma.reportExport.updateMany({
      where: { id: exportId, status: { in: ACTIVE_EXPORT_STATUSES } },
      data: { status: S.generating, attempts: { increment: 1 } },
    });
    if (claimed.count === 0) return;
    const row = await this.prisma.reportExport.findUnique({
      where: { id: exportId },
      include: {
        user: {
          select: {
            email: true,
            emailVerified: true,
            fname: true,
            deletedAt: true,
          },
        },
      },
    });
    if (!row) return;
    const { user } = row;
    if (!this.config.enabled || user.deletedAt || !user.emailVerified) {
      await this.finish(exportId, S.failed, 'export_not_allowed');
      return;
    }
    const language: SupportedLanguage = resolveSupportedLanguage(row.language);
    const range = { from: row.fromDate, to: row.toDate };
    const reports = EXPORT_REPORTS.filter((r) => row.reports.includes(r));
    const key = exportObjectKey(row.id);
    try {
      const { trades, journals } = await this.loadData(
        row.userId,
        reports,
        range,
        row.timeZone,
      );
      const rowCount =
        (reports.includes('trade_history') ? trades.length : 0) +
        (reports.includes('journal') ? journals.length : 0) +
        (reports.includes('calendar')
          ? buildCalendarRows(trades, row.timeZone, range).length
          : 0) +
        (reports.includes('analytics')
          ? analyticsRowCount(buildAnalytics(trades, row.timeZone, range))
          : 0);
      if (rowCount > this.config.maxRows) {
        await this.refuseTooLarge(row.id, user, language, rowCount);
        return;
      }
      const bytes = await buildWorkbook({
        reports,
        language,
        timeZone: row.timeZone,
        range,
        trades,
        journals,
      });
      if (bytes.length > this.config.maxBytes) {
        await this.refuseTooLarge(row.id, user, language, rowCount);
        return;
      }
      await this.storage.put(key, bytes);
      const expiresAt = new Date(Date.now() + EXPORT_LINK_TTL_MS);
      await this.prisma.reportExport.update({
        where: { id: row.id },
        data: {
          objectKey: key,
          rowCount,
          byteSize: bytes.length,
          expiresAt,
          // A retry stores a fresh object: an earlier attempt's delete no
          // longer applies.
          objectDeletedAt: null,
        },
      });
      await this.queue.add(
        EXPORT_EXPIRE_JOB,
        { exportId: row.id },
        {
          jobId: exportJobId(row.id, EXPORT_EXPIRE_JOB),
          delay: EXPORT_LINK_TTL_MS,
          attempts: 5,
          backoff: { type: 'exponential', delay: 60_000 },
        },
      );
      const token = signExportToken(this.config.linkSecret!, row.id, expiresAt);
      const sent = await this.email.sendReportExportReady(user.email, {
        fname: user.fname,
        reportNames: reports.map((r) => SHEET_STRINGS[language].sheets[r]),
        fromDate: range.from,
        toDate: range.to,
        language,
        supportEmail: this.email.supportAddress(),
        downloadUrl: `${this.config.publicBaseUrl}/export/v1/download?token=${encodeURIComponent(token)}`,
        expiresAt,
        timeZone: row.timeZone,
      });
      if (!sent) {
        // Nobody holds the link, so the file has no reason to stay.
        await this.deleteObject(row.id, key);
        await this.finish(row.id, S.emailFailed, 'export_email_failed');
        return;
      }
      await this.finish(row.id, S.sent, null);
    } catch (error) {
      this.logger.error(`Export ${row.id} failed: ${(error as Error).name}`);
      Sentry.captureException(error, {
        extra: { exportId: row.id, context: 'ExportService.generate' },
      });
      await this.deleteObject(row.id, key).catch(() => undefined);
      if (!finalAttempt) {
        await this.prisma.reportExport.update({
          where: { id: row.id },
          data: {
            status: S.queued,
            objectKey: null,
            expiresAt: null,
            objectDeletedAt: null,
          },
        });
        throw error;
      }
      await this.finish(row.id, S.failed, 'export_failed');
      await this.email.sendReportExportProblem(user.email, {
        fname: user.fname,
        language,
        reason: 'failed',
      });
    }
  }

  private async refuseTooLarge(
    exportId: string,
    user: { email: string; fname: string },
    language: SupportedLanguage,
    rowCount: number,
  ) {
    await this.prisma.reportExport.update({
      where: { id: exportId },
      data: {
        status: S.tooLarge,
        errorCode: 'export_too_large',
        rowCount,
        completedAt: new Date(),
      },
    });
    await this.email.sendReportExportProblem(user.email, {
      fname: user.fname,
      language,
      reason: 'too_large',
      rowCount,
      maxRows: this.config.maxRows,
    });
  }

  private finish(exportId: string, status: string, errorCode: string | null) {
    return this.prisma.reportExport.update({
      where: { id: exportId },
      data: { status, errorCode, completedAt: new Date() },
    });
  }

  private async deleteObject(exportId: string, key: string) {
    await this.storage.delete(key);
    await this.prisma.reportExport.updateMany({
      where: { id: exportId, objectKey: key },
      data: { objectDeletedAt: new Date() },
    });
  }

  /** Deletes the file once its link has expired (delayed job and sweep). */
  async expire(exportId: string): Promise<void> {
    const row = await this.prisma.reportExport.findUnique({
      where: { id: exportId },
      select: {
        id: true,
        objectKey: true,
        objectDeletedAt: true,
        status: true,
      },
    });
    if (!row) {
      // The account was deleted; the cascade took the row, not the file.
      await this.storage.delete(exportObjectKey(exportId));
      return;
    }
    if (row.objectKey && !row.objectDeletedAt) {
      await this.deleteObject(row.id, row.objectKey);
    }
    if (row.status === S.sent) {
      await this.prisma.reportExport.update({
        where: { id: row.id },
        data: { status: S.expired },
      });
    }
  }

  /**
   * Safety net for lost delayed jobs: deletes every file past its expiry,
   * fails exports stuck in the queue, and prunes old rows.
   */
  async sweep(now = new Date()): Promise<void> {
    const due = await this.prisma.reportExport.findMany({
      where: {
        objectKey: { not: null },
        objectDeletedAt: null,
        expiresAt: { lte: now },
      },
      select: { id: true },
      take: 200,
    });
    for (const { id } of due) {
      try {
        await this.expire(id);
      } catch (error) {
        this.logger.warn(`Export ${id} cleanup will retry`);
        Sentry.captureException(error, {
          extra: { exportId: id, context: 'ExportService.sweep' },
        });
      }
    }
    const stuck = await this.prisma.reportExport.findMany({
      where: {
        status: { in: ACTIVE_EXPORT_STATUSES },
        createdAt: { lt: new Date(now.getTime() - STUCK_AFTER_MS) },
      },
      include: { user: { select: { email: true, fname: true } } },
      take: 50,
    });
    for (const row of stuck) {
      const moved = await this.prisma.reportExport.updateMany({
        where: { id: row.id, status: { in: ACTIVE_EXPORT_STATUSES } },
        data: {
          status: S.failed,
          errorCode: 'export_failed',
          completedAt: now,
        },
      });
      if (moved.count) {
        if (row.objectKey) {
          await this.deleteObject(row.id, row.objectKey).catch(() => undefined);
        }
        await this.email.sendReportExportProblem(row.user.email, {
          fname: row.user.fname,
          language: row.language,
          reason: 'failed',
        });
      }
    }
    await this.prisma.reportExport.deleteMany({
      where: {
        createdAt: { lt: new Date(now.getTime() - KEEP_ROWS_MS) },
        OR: [{ objectKey: null }, { objectDeletedAt: { not: null } }],
      },
    });
  }

  /** Account deletion: erase stored files before the cascade drops the rows. */
  async purgeUser(userId: string): Promise<void> {
    const rows = await this.prisma.reportExport.findMany({
      where: { userId, objectKey: { not: null }, objectDeletedAt: null },
      select: { id: true, objectKey: true },
    });
    for (const row of rows) await this.deleteObject(row.id, row.objectKey!);
  }

  /** Resolves an emailed link (public, no session; the link is the key). */
  async download(token: string | undefined): Promise<DownloadOutcome> {
    if (!this.config.linkSecret) {
      return { kind: 'page', page: 'invalid', language: null };
    }
    const check = verifyExportToken(this.config.linkSecret, token);
    if (!check.ok) {
      const language =
        check.reason === 'expired'
          ? ((
              await this.prisma.reportExport.findUnique({
                where: { id: check.exportId },
                select: { language: true },
              })
            )?.language ?? null)
          : null;
      return { kind: 'page', page: check.reason, language };
    }
    const row = await this.prisma.reportExport.findUnique({
      where: { id: check.exportId },
    });
    if (!row) return { kind: 'page', page: 'expired', language: null };
    if (
      row.status !== S.sent ||
      !row.objectKey ||
      row.objectDeletedAt ||
      !row.expiresAt ||
      row.expiresAt.getTime() !== check.expiresAt.getTime() ||
      row.expiresAt <= new Date()
    ) {
      return { kind: 'page', page: 'expired', language: row.language };
    }
    const filename = exportFilename({ from: row.fromDate, to: row.toDate });
    try {
      const url = await this.storage.signedDownloadUrl(
        row.objectKey,
        filename,
        this.config.downloadUrlTtlSeconds,
      );
      if (url) return { kind: 'redirect', url };
      return {
        kind: 'file',
        bytes: await this.storage.read(row.objectKey),
        filename,
      };
    } catch (error) {
      Sentry.captureException(error, {
        extra: { exportId: row.id, context: 'ExportService.download' },
      });
      return { kind: 'page', page: 'unavailable', language: row.language };
    }
  }
}
