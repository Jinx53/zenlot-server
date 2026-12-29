import { randomUUID } from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { Queue } from 'bullmq';
import { TRADE_HAS_OWN_CONTENT } from '../attachments/attachment-projections';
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
import { ExportSource, LoadBudget, SourceTooLargeError } from './export-source';
import {
  recipientHash,
  signExportToken,
  verifyExportToken,
} from './export-token';
import {
  EXPORT_LATE_WRITE_MS,
  ExportStorage,
  exportObjectKey,
} from './storage/export-storage';
import {
  buildWorkbook,
  WorkbookTooLargeError,
} from './workbook/build-workbook';
import {
  analyticsRowCount,
  buildAnalytics,
  buildCalendarRows,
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

/** Serializes admission across users, so the global cap holds. */
const EXPORT_ADMISSION_LOCK = 94_000_101;
/** A link issued this long ago without its send recorded is given up. */
const PUBLISH_STUCK_AFTER_MS = 10 * 60_000;

/** Which limit stopped an export, how far it got (a lower bound), and the limit. */
type TooLarge = {
  reason: 'rows' | 'text' | 'bytes';
  measured: number;
  limit: number;
};

/** This attempt lost the export to a newer attempt or the sweep. */
class LeaseLostError extends Error {
  constructor() {
    super('Export lease lost');
    this.name = 'LeaseLostError';
  }
}

export const exportFilename = (range: Range) =>
  `zenlot-report-${range.from}-to-${range.to}.xlsx`;

/**
 * Excel report export (SCRUM-101). A request is checked and queued here; a
 * worker builds the .xlsx, stores it privately in R2 for 24 hours and emails
 * a signed link to the account's verified address only. The link resolves
 * here to a short-lived storage URL, or to a page offering a new export.
 */
/** What decides whether an issued link still works, besides the export itself. */
const LINK_USER = {
  email: true,
  emailVerified: true,
  deletedAt: true,
  authVersion: true,
} as const;
type LinkUser = {
  email: string;
  emailVerified: boolean;
  deletedAt: Date | null;
  authVersion: number;
};
type LinkState =
  | { usable: true }
  | { usable: false; reason: 'expired' | 'email_changed' | 'access_changed' };

@Injectable()
export class ExportService {
  /** Ledger records looked at per page, and pages per sweep. */
  static CLEANUP_PAGE = 500;
  static CLEANUP_PAGES = 20;
  /** Where the last sweep's cleanup stopped; it carries on from there. */
  private cleanupAfter: { createdAt: Date; key: string } | null = null;

  private readonly logger = new Logger(ExportService.name);
  private health: { ok: boolean; at: number } | null = null;
  private readonly source: ExportSource;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: ExportStorage,
    private readonly email: EmailService,
    @InjectQueue(EXPORT_QUEUE) private readonly queue: Queue,
    @Inject(EXPORT_CONFIG) private readonly config: ExportConfig,
  ) {
    this.source = new ExportSource(prisma);
  }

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
    return (await this.measure(userId, reports, range, zone)).counts;
  }

  /**
   * Sheet rows, and the source rows a worker would read for them: every
   * trade in the range for trade history, or every closed trade for the
   * calendar and analytics, plus journal entries and trade notes.
   */
  private async measure(
    userId: string,
    reports: ExportReport[],
    range: Range,
    zone: string,
  ): Promise<{ counts: RowCounts; sourceRows: number }> {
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
    const sourceRows =
      (reports.includes('trade_history') ? trades : closed) +
      journals +
      tradeNotes;
    return { counts, sourceRows };
  }

  /**
   * How to get under the cap: the share of the range that fits, as a number
   * of days, and the largest sheet, which is usually the one to leave out.
   */
  private tooLarge(counts: RowCounts, range: Range, sourceRows = 0) {
    const totalRows = Math.max(
      sourceRows,
      Object.values(counts).reduce((a, b) => a + (b ?? 0), 0),
    );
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

    const { counts, sourceRows } = await this.measure(
      userId,
      reports,
      range,
      zone,
    );
    const size = this.tooLarge(counts, range, sourceRows);
    if (size.totalRows > this.config.maxRows) {
      throw new ExportError(
        HttpStatus.PAYLOAD_TOO_LARGE,
        'export_too_large',
        size,
      );
    }

    const created = await this.prisma.$transaction(async (tx) => {
      // Admission is serialized across users, so two requests can't both
      // take the last place under the global cap; it is a short section.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${EXPORT_ADMISSION_LOCK})`;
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
      await this.prisma.reportExport.updateMany({
        where: { id: created.id, status: S.queued },
        data: {
          status: S.failed,
          errorCode: 'export_unavailable',
          completedAt: new Date(),
        },
      });
      throw new ExportError(
        HttpStatus.SERVICE_UNAVAILABLE,
        'export_unavailable',
        { retryAfterSeconds: 60 },
      );
    }
    return this.view(created, null, user.email);
  }

  /**
   * Whether an issued link still downloads, and why not. The download uses
   * these same checks, so the status never says a link works when it won't.
   * Null when no link was issued.
   */
  private linkState(
    row: {
      status: string;
      publishedAt?: Date | null;
      objectKey?: string | null;
      objectDeletedAt?: Date | null;
      expiresAt: Date | null;
      recipientHash?: string | null;
      recipientAuthVersion?: number | null;
    },
    user: LinkUser,
    now = new Date(),
  ): LinkState | null {
    if (!row.publishedAt || !this.config.linkSecret) return null;
    const issued = row.status === S.sent || row.status === S.generating;
    if (
      !issued ||
      !row.objectKey ||
      row.objectDeletedAt ||
      !row.expiresAt ||
      row.expiresAt <= now
    ) {
      return { usable: false, reason: 'expired' };
    }
    if (
      row.recipientHash !== recipientHash(this.config.linkSecret, user.email)
    ) {
      return { usable: false, reason: 'email_changed' };
    }
    if (
      user.deletedAt ||
      !user.emailVerified ||
      user.authVersion !== row.recipientAuthVersion
    ) {
      return { usable: false, reason: 'access_changed' };
    }
    return { usable: true };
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
      publishedAt?: Date | null;
      recipientHash?: string | null;
      tooLargeReason?: string | null;
      tooLargeMeasured?: number | null;
      tooLargeLimit?: number | null;
      objectKey?: string | null;
      objectDeletedAt?: Date | null;
      recipientAuthVersion?: number | null;
    },
    /** The account now; null for a request just accepted, which has no link yet. */
    user: LinkUser | null,
    email: string = user?.email ?? '',
  ) {
    const range = { from: row.fromDate, to: row.toDate };
    const link = user ? this.linkState(row, user) : null;
    return {
      id: row.id,
      status: row.status,
      errorCode: row.errorCode,
      reports: row.reports,
      from: row.fromDate,
      to: row.toDate,
      rowCount: row.rowCount,
      maxRows: this.config.maxRows,
      // The account's current address: where the next export goes.
      email,
      // For an issued link: whether it went to that same address.
      sentToCurrentEmail:
        row.publishedAt && row.recipientHash && this.config.linkSecret
          ? row.recipientHash === recipientHash(this.config.linkSecret, email)
          : null,
      // For an issued link: whether it still downloads, by the same checks
      // as the download itself, and why not.
      linkUsable: link ? link.usable : null,
      linkEndedReason: link && !link.usable ? link.reason : null,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      linkHours: EXPORT_LINK_TTL_MS / 3_600_000,
      tooLarge: this.tooLargeView(row, range),
    };
  }

  /** Why a queued export was refused as too large, and a way forward. */
  private tooLargeView(
    row: {
      status: string;
      reports: string[];
      tooLargeReason?: string | null;
      tooLargeMeasured?: number | null;
      tooLargeLimit?: number | null;
    },
    range: Range,
  ) {
    if (
      row.status !== S.tooLarge ||
      !row.tooLargeReason ||
      !row.tooLargeMeasured ||
      !row.tooLargeLimit
    ) {
      return null;
    }
    const days = daysInclusive(range.from, range.to);
    // The measure is a lower bound, so this is an upper bound on what fits.
    const fits = Math.floor((days * row.tooLargeLimit) / row.tooLargeMeasured);
    return {
      reason: row.tooLargeReason as TooLarge['reason'],
      atLeast: row.tooLargeMeasured,
      limit: row.tooLargeLimit,
      suggestedDays: fits >= 1 && fits < days ? fits : null,
    };
  }

  async status(userId: string, exportId: string) {
    const row = await this.prisma.reportExport.findFirst({
      where: { id: exportId, userId },
      include: { user: { select: LINK_USER } },
    });
    if (!row) throw new ExportError(HttpStatus.NOT_FOUND, 'export_not_found');
    return this.view(row, row.user);
  }

  /** The newest export, so the screen can show one still in progress. */
  async latest(userId: string) {
    const row = await this.prisma.reportExport.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: { user: { select: LINK_USER } },
    });
    return row ? this.view(row, row.user) : null;
  }

  /**
   * Builds, stores and emails one export. Throws only for a retryable
   * failure while attempts remain; every final outcome is written to the row
   * and, when nothing will arrive, the trader gets an email saying why.
   *
   * Each attempt claims the row with its own lease token, and every later
   * change checks it: an attempt that a newer one or the sweep took over
   * stops, deletes only its own file, and sends nothing. The link is issued
   * in one transaction that re-reads the account under a share lock, so it
   * goes only to the address the account holds at that moment.
   */
  async generate(exportId: string, finalAttempt: boolean): Promise<void> {
    const lease = randomUUID();
    const claimed = await this.prisma.reportExport.updateMany({
      where: {
        id: exportId,
        status: { in: ACTIVE_EXPORT_STATUSES },
        publishedAt: null,
      },
      data: {
        status: S.generating,
        attempts: { increment: 1 },
        leaseToken: lease,
        claimedAt: new Date(),
      },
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
      await this.finish(exportId, lease, S.failed, 'export_not_allowed');
      return;
    }
    const language: SupportedLanguage = resolveSupportedLanguage(row.language);
    const range = { from: row.fromDate, to: row.toDate };
    const reports = EXPORT_REPORTS.filter((r) => row.reports.includes(r));
    const key = exportObjectKey(row.id, lease);
    let stored = false;
    let issued: {
      email: string;
      fname: string;
      expiresAt: Date;
      authVersion: number;
    } | null = null;
    try {
      const budget = new LoadBudget(
        this.config.maxRows,
        this.config.maxTextChars,
      );
      const { trades, journals } = await this.source.load(
        row.userId,
        reports,
        this.bounds(range, row.timeZone),
        budget,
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
        throw new SourceTooLargeError('rows', rowCount, this.config.maxRows);
      }
      const bytes = await buildWorkbook(
        {
          reports,
          language,
          timeZone: row.timeZone,
          range,
          trades,
          journals,
        },
        this.config.maxBytes,
      );
      // Record the file before uploading, only while this attempt still owns
      // the export, so cleanup can always find it, even after a late upload.
      const recorded = await this.prisma.$transaction(async (tx) => {
        const owns = await tx.reportExport.count({
          where: { id: row.id, leaseToken: lease, status: S.generating },
        });
        if (!owns) return false;
        await tx.reportExportObject.create({
          data: { key, exportId: row.id, userId: row.userId },
        });
        return true;
      });
      if (!recorded) return;
      stored = true;
      await this.storage.put(key, bytes);
      const expiresAt = new Date(Date.now() + EXPORT_LINK_TTL_MS);
      // Scheduled before the link exists, so nothing waits between issuing
      // the link and sending it. A job for a file that was never issued
      // just deletes that file.
      await this.scheduleExpiry(row.id, key, lease, expiresAt);
      issued = await this.prisma.$transaction(async (tx) => {
        // An email change or deletion waits for this, or this sees it.
        await tx.$queryRaw`SELECT "id" FROM "user" WHERE "id" = ${row.userId} FOR SHARE`;
        const owner = await tx.user.findUnique({
          where: { id: row.userId },
          select: {
            email: true,
            emailVerified: true,
            fname: true,
            deletedAt: true,
            authVersion: true,
          },
        });
        if (!owner || owner.deletedAt || !owner.emailVerified) return null;
        const moved = await tx.reportExport.updateMany({
          where: {
            id: row.id,
            leaseToken: lease,
            status: S.generating,
            publishedAt: null,
          },
          data: {
            objectKey: key,
            rowCount,
            byteSize: bytes.length,
            expiresAt,
            objectDeletedAt: null,
            publishedAt: new Date(),
            recipientHash: recipientHash(this.config.linkSecret!, owner.email),
            // Any email change (and any other credential change) moves it.
            recipientAuthVersion: owner.authVersion,
          },
        });
        if (moved.count === 0) throw new LeaseLostError();
        return {
          email: owner.email,
          fname: owner.fname,
          expiresAt,
          authVersion: owner.authVersion,
        };
      });
      if (!issued) {
        await this.discard(row.id, key);
        await this.finish(row.id, lease, S.failed, 'export_not_allowed');
        return;
      }
    } catch (error) {
      if (stored && !issued) await this.discard(row.id, key);
      if (error instanceof LeaseLostError) return;
      if (error instanceof SourceTooLargeError) {
        await this.refuseTooLarge(row.id, row.userId, lease, language, error);
        return;
      }
      if (error instanceof WorkbookTooLargeError) {
        await this.refuseTooLarge(row.id, row.userId, lease, language, {
          reason: 'bytes',
          measured: error.measured,
          limit: error.limit,
        });
        return;
      }
      this.logger.error(`Export ${row.id} failed: ${(error as Error).name}`);
      Sentry.captureException(error, {
        extra: { exportId: row.id, context: 'ExportService.generate' },
      });
      if (!finalAttempt) {
        const reset = await this.prisma.reportExport.updateMany({
          where: { id: row.id, leaseToken: lease, status: S.generating },
          data: { status: S.queued, leaseToken: null },
        });
        // Another attempt owns the export now: it decides the outcome.
        if (reset.count === 0) return;
        throw error;
      }
      if (await this.finish(row.id, lease, S.failed, 'export_failed')) {
        await this.tellProblem(row.userId, language, { reason: 'failed' });
      }
      return;
    }

    // Last check before the email: this attempt still owns the export and the
    // account is still the one the link was issued to. A change after this
    // moment can't recall the email, but the link then stops working.
    if (!(await this.stillDeliverable(row.id, row.userId, lease, issued))) {
      await this.discard(row.id, key);
      await this.finish(row.id, lease, S.failed, 'export_not_allowed');
      return;
    }
    const token = signExportToken(
      this.config.linkSecret!,
      row.id,
      issued.expiresAt,
    );
    const sent = await this.email.sendReportExportReady(issued.email, {
      fname: issued.fname,
      reportNames: reports.map((r) => SHEET_STRINGS[language].sheets[r]),
      fromDate: range.from,
      toDate: range.to,
      language,
      supportEmail: this.email.supportAddress(),
      downloadUrl: `${this.config.publicBaseUrl}/export/v1/download?token=${encodeURIComponent(token)}`,
      expiresAt: issued.expiresAt,
      timeZone: row.timeZone,
    });
    if (!sent) {
      // Nobody holds the link, so the file has no reason to stay.
      await this.deleteObject(row.id, key);
      await this.finish(row.id, lease, S.emailFailed, 'export_email_failed');
      return;
    }
    await this.finish(row.id, lease, S.sent, null);
  }

  private async refuseTooLarge(
    exportId: string,
    userId: string,
    lease: string,
    language: SupportedLanguage,
    limit: TooLarge,
  ) {
    const moved = await this.prisma.reportExport.updateMany({
      where: { id: exportId, leaseToken: lease, status: S.generating },
      data: {
        status: S.tooLarge,
        errorCode: 'export_too_large',
        rowCount: limit.reason === 'rows' ? limit.measured : null,
        tooLargeReason: limit.reason,
        tooLargeMeasured: limit.measured,
        tooLargeLimit: limit.limit,
        completedAt: new Date(),
      },
    });
    if (moved.count === 0) return;
    await this.tellProblem(userId, language, {
      reason: 'too_large',
      limitKind: limit.reason,
      rowCount: limit.reason === 'rows' ? limit.measured : undefined,
      maxRows: this.config.maxRows,
      maxBytes: limit.reason === 'bytes' ? limit.limit : undefined,
    });
  }

  /**
   * Emails why nothing will arrive, to the account's address as it is now,
   * and only while it is verified and the account isn't being deleted.
   */
  private async tellProblem(
    userId: string,
    language: SupportedLanguage,
    details: {
      reason: 'too_large' | 'failed';
      limitKind?: TooLarge['reason'];
      rowCount?: number;
      maxRows?: number;
      maxBytes?: number;
    },
  ) {
    const owner = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        email: true,
        emailVerified: true,
        fname: true,
        deletedAt: true,
      },
    });
    if (!owner || owner.deletedAt || !owner.emailVerified) return;
    await this.email.sendReportExportProblem(owner.email, {
      fname: owner.fname,
      language,
      ...details,
    });
  }

  private async scheduleExpiry(
    exportId: string,
    key: string,
    lease: string,
    expiresAt: Date,
  ) {
    try {
      await this.queue.add(
        EXPORT_EXPIRE_JOB,
        { exportId, objectKey: key },
        {
          jobId: exportJobId(exportId, `${EXPORT_EXPIRE_JOB}__${lease}`),
          delay: Math.max(0, expiresAt.getTime() - Date.now()),
          attempts: 5,
          backoff: { type: 'exponential', delay: 60_000 },
        },
      );
    } catch (error) {
      // The sweep deletes expired files too.
      Sentry.captureException(error, {
        extra: { exportId, context: 'ExportService.scheduleExpiry' },
      });
    }
  }

  /** Whether an issued link may still be emailed by this attempt. */
  private async stillDeliverable(
    exportId: string,
    userId: string,
    lease: string,
    issued: { email: string; authVersion: number },
  ): Promise<boolean> {
    const [row, owner] = await Promise.all([
      this.prisma.reportExport.findUnique({
        where: { id: exportId },
        select: { status: true, leaseToken: true, publishedAt: true },
      }),
      this.prisma.user.findUnique({
        where: { id: userId },
        select: {
          email: true,
          emailVerified: true,
          deletedAt: true,
          authVersion: true,
        },
      }),
    ]);
    return (
      !!row &&
      row.status === S.generating &&
      row.leaseToken === lease &&
      !!row.publishedAt &&
      !!owner &&
      !owner.deletedAt &&
      owner.emailVerified &&
      owner.authVersion === issued.authVersion &&
      owner.email === issued.email
    );
  }

  /** Ends the export if this attempt still owns it; returns whether it did. */
  private async finish(
    exportId: string,
    lease: string,
    status: string,
    errorCode: string | null,
  ): Promise<boolean> {
    const moved = await this.prisma.reportExport.updateMany({
      where: { id: exportId, leaseToken: lease, status: S.generating },
      data: { status, errorCode, completedAt: new Date() },
    });
    return moved.count > 0;
  }

  /**
   * Deletes a stored file. Its record stays: the sweep removes it only once
   * no late upload of that file can still land (EXPORT_LATE_WRITE_MS).
   */
  private async deleteObject(exportId: string, key: string) {
    await this.storage.delete(key);
    const now = new Date();
    await this.prisma.reportExportObject.updateMany({
      where: { key },
      data: { lastDeletedAt: now },
    });
    await this.prisma.reportExport.updateMany({
      where: { id: exportId, objectKey: key },
      data: { objectDeletedAt: now },
    });
  }

  /** As deleteObject, but a failure is left to the sweep instead of thrown. */
  private async discard(exportId: string, key: string) {
    try {
      await this.deleteObject(exportId, key);
    } catch (error) {
      this.logger.warn(`Export ${exportId} file cleanup will retry`);
      Sentry.captureException(error, {
        extra: { exportId, context: 'ExportService.discard' },
      });
    }
  }

  /** Whether a link or a running attempt still needs this file. */
  private needed(
    row: {
      id: string;
      status: string;
      leaseToken: string | null;
      publishedAt: Date | null;
      objectKey: string | null;
      objectDeletedAt: Date | null;
      expiresAt: Date | null;
    } | null,
    key: string,
    now: Date,
  ): boolean {
    if (!row) return false;
    const live =
      !!row.publishedAt &&
      row.objectKey === key &&
      !row.objectDeletedAt &&
      !!row.expiresAt &&
      row.expiresAt > now &&
      (row.status === S.sent || row.status === S.generating);
    const running =
      row.status === S.generating &&
      !!row.leaseToken &&
      exportObjectKey(row.id, row.leaseToken) === key;
    return live || running;
  }

  /**
   * Deletes every recorded file no link or running attempt needs. A record is
   * kept until a delete succeeds after its late-upload window has passed, so
   * an upload that lands after an earlier delete is still caught.
   */
  private async cleanUpObjects(now: Date) {
    const settledBefore = new Date(now.getTime() - EXPORT_LATE_WRITE_MS);
    for (let page = 0; page < ExportService.CLEANUP_PAGES; page++) {
      const after = this.cleanupAfter;
      // Seek past what was looked at, so records still in use (live links,
      // running attempts) never hold back the ones behind them.
      const objects = await this.prisma.reportExportObject.findMany({
        where: after
          ? {
              OR: [
                { createdAt: { gt: after.createdAt } },
                { createdAt: after.createdAt, key: { gt: after.key } },
              ],
            }
          : {},
        orderBy: [{ createdAt: 'asc' }, { key: 'asc' }],
        take: ExportService.CLEANUP_PAGE,
      });
      const last = objects.at(-1);
      // A short page is the end of the ledger: start from the top next time.
      this.cleanupAfter =
        last && objects.length === ExportService.CLEANUP_PAGE
          ? { createdAt: last.createdAt, key: last.key }
          : null;
      if (!objects.length) return;
      const exports = await this.prisma.reportExport.findMany({
        where: { id: { in: [...new Set(objects.map((o) => o.exportId))] } },
      });
      const byId = new Map(exports.map((e) => [e.id, e]));
      for (const object of objects) {
        const row = byId.get(object.exportId) ?? null;
        if (this.needed(row, object.key, now)) continue;
        try {
          await this.deleteObject(object.exportId, object.key);
          if (object.createdAt < settledBefore) {
            await this.prisma.reportExportObject.deleteMany({
              where: { key: object.key },
            });
          }
        } catch (error) {
          // The record stays, so the next pass deletes it again.
          this.logger.warn(`Export ${object.exportId} file cleanup will retry`);
          Sentry.captureException(error, {
            extra: {
              exportId: object.exportId,
              context: 'ExportService.sweep',
            },
          });
        }
      }
      if (!this.cleanupAfter) return;
    }
  }

  /**
   * Deletes a file once its link has expired (delayed job and sweep). A job
   * for an earlier attempt's file deletes only that file, which no link
   * points to; a job that fires early schedules itself again.
   */
  async expire(exportId: string, objectKey?: string): Promise<void> {
    const ownKey =
      objectKey?.startsWith(`exports/${exportId}/`) === true
        ? objectKey
        : undefined;
    const row = await this.prisma.reportExport.findUnique({
      where: { id: exportId },
      select: {
        id: true,
        objectKey: true,
        objectDeletedAt: true,
        status: true,
        expiresAt: true,
      },
    });
    if (!row) {
      // The account was deleted; the cascade took the row, not the file.
      if (ownKey) await this.deleteObject(exportId, ownKey);
      return;
    }
    if (ownKey && ownKey !== row.objectKey) {
      await this.deleteObject(row.id, ownKey);
      return;
    }
    const remaining = row.expiresAt ? row.expiresAt.getTime() - Date.now() : 0;
    if (remaining > 0) {
      await this.queue.add(
        EXPORT_EXPIRE_JOB,
        { exportId: row.id, objectKey: row.objectKey },
        {
          jobId: exportJobId(
            row.id,
            `${EXPORT_EXPIRE_JOB}__at${row.expiresAt!.getTime()}`,
          ),
          delay: remaining,
          attempts: 5,
          backoff: { type: 'exponential', delay: 60_000 },
        },
      );
      return;
    }
    if (row.objectKey && !row.objectDeletedAt) {
      await this.deleteObject(row.id, row.objectKey);
    }
    await this.prisma.reportExport.updateMany({
      where: { id: row.id, status: S.sent },
      data: { status: S.expired },
    });
  }

  /**
   * Safety net: deletes every file past its expiry, fails exports stuck in
   * the queue or in a worker, and prunes old rows. Failing an export clears
   * its lease, so a worker still running it can no longer publish or send.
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
    const cutoff = new Date(now.getTime() - STUCK_AFTER_MS);
    const publishCutoff = new Date(now.getTime() - PUBLISH_STUCK_AFTER_MS);
    const stuck = await this.prisma.reportExport.findMany({
      where: {
        OR: [
          { status: S.queued, claimedAt: null, createdAt: { lt: cutoff } },
          { status: S.queued, claimedAt: { lt: cutoff } },
          {
            status: S.generating,
            publishedAt: null,
            claimedAt: { lt: cutoff },
          },
          { status: S.generating, claimedAt: null, createdAt: { lt: cutoff } },
          { status: S.generating, publishedAt: { lt: publishCutoff } },
        ],
      },
      take: 50,
    });
    for (const row of stuck) {
      // Only the state the sweep saw: if the worker published or a new
      // attempt claimed it since, this changes nothing.
      const moved = await this.prisma.reportExport.updateMany({
        where: {
          id: row.id,
          status: row.status,
          leaseToken: row.leaseToken,
          publishedAt: row.publishedAt,
          claimedAt: row.claimedAt,
        },
        data: {
          status: S.failed,
          errorCode: 'export_failed',
          completedAt: now,
          leaseToken: null,
        },
      });
      if (!moved.count) continue;
      // Once a link was issued it may have arrived; a second email saying
      // nothing was sent could be wrong, so only unpublished ones get one.
      if (!row.publishedAt) {
        await this.tellProblem(
          row.userId,
          resolveSupportedLanguage(row.language),
          { reason: 'failed' },
        );
      }
    }
    // Files no link or running attempt needs: failed deletes, earlier
    // attempts, failed exports, expired links and late uploads.
    await this.cleanUpObjects(now);
    await this.prisma.reportExport.deleteMany({
      where: {
        createdAt: { lt: new Date(now.getTime() - KEEP_ROWS_MS) },
        OR: [{ objectKey: null }, { objectDeletedAt: { not: null } }],
      },
    });
  }

  /** Ends an issued link: deletes its file and marks the export expired. */
  private async revoke(exportId: string, objectKey: string) {
    try {
      await this.deleteObject(exportId, objectKey);
    } catch (error) {
      // The download is refused either way; the sweep deletes it at expiry.
      Sentry.captureException(error, {
        extra: { exportId, context: 'ExportService.revoke' },
      });
    }
    await this.prisma.reportExport.updateMany({
      where: { id: exportId, objectKey },
      data: { status: S.expired, errorCode: 'export_link_revoked' },
    });
  }

  /** Account deletion: erase stored files before the cascade drops the rows. */
  async purgeUser(userId: string): Promise<void> {
    const [objects, issued] = await Promise.all([
      this.prisma.reportExportObject.findMany({ where: { userId } }),
      this.prisma.reportExport.findMany({
        where: { userId, objectKey: { not: null }, objectDeletedAt: null },
        select: { id: true, objectKey: true },
      }),
    ]);
    const keys = new Map<string, string>();
    for (const o of objects) keys.set(o.key, o.exportId);
    for (const r of issued) keys.set(r.objectKey!, r.id);
    // A failed delete throws, so the account deletion retries. The records
    // have no relation to the account, so they outlive its deletion and the
    // sweep deletes any late upload after it.
    for (const [key, exportId] of keys) await this.deleteObject(exportId, key);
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
      include: {
        user: { select: LINK_USER },
      },
    });
    if (!row) return { kind: 'page', page: 'expired', language: null };
    // Issued links work from the moment the email goes out.
    const issued =
      row.status === S.sent ||
      (row.status === S.generating && row.publishedAt !== null);
    if (
      !issued ||
      !row.objectKey ||
      row.objectDeletedAt ||
      !row.expiresAt ||
      row.expiresAt.getTime() !== check.expiresAt.getTime() ||
      row.expiresAt <= new Date()
    ) {
      return { kind: 'page', page: 'expired', language: row.language };
    }
    // The link belongs to the address it went to and the account as it was.
    // If the email or sign-in details changed, or the account is being
    // deleted, it stops working for good.
    if (!this.linkState(row, row.user)?.usable) {
      await this.revoke(row.id, row.objectKey);
      return { kind: 'page', page: 'expired', language: row.language };
    }
    // A storage URL never outlives the link it came from.
    const remaining = Math.floor((row.expiresAt.getTime() - Date.now()) / 1000);
    if (remaining < 1) {
      return { kind: 'page', page: 'expired', language: row.language };
    }
    const filename = exportFilename({ from: row.fromDate, to: row.toDate });
    try {
      const url = await this.storage.signedDownloadUrl(
        row.objectKey,
        filename,
        Math.min(this.config.downloadUrlTtlSeconds, remaining),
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
