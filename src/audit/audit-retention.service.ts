import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as Sentry from '@sentry/nestjs';
import { Prisma, PrismaClient } from '../../prisma/generated/prisma/client';
import { BACKGROUND_PRISMA } from '../prisma/background-prisma';
import {
  auditRetentionConfig,
  daysBefore,
  monthsBefore,
} from './audit-retention.config';

/** Logged on every token refresh, so it is kept for a shorter time. */
const REFRESH_ACTION = 'AUTH_REFRESH_SUCCESS';
const BATCH_SIZE = 1_000;
/** Lets other queries through between batches. */
const BATCH_PAUSE_MS = 100;
/** How early to warn that a hold is about to end. */
const HOLD_WARNING_DAYS = 14;

export interface AuditRetentionResult {
  mode: 'off' | 'dry-run' | 'delete';
  /** Rows deleted, or rows that would be deleted in a dry run. */
  refreshes: number;
  others: number;
  /** Rows past their period that a hold keeps. */
  held: number;
}

/** Deletes `auditLog` rows past their period. See docs/AUDIT_RETENTION.md. */
@Injectable()
export class AuditRetentionService {
  private readonly logger = new Logger(AuditRetentionService.name);

  constructor(
    @Inject(BACKGROUND_PRISMA) private readonly prisma: PrismaClient,
    private readonly config: ConfigService,
  ) {}

  async run(now = new Date()): Promise<AuditRetentionResult> {
    const { mode, months, refreshDays } = auditRetentionConfig(this.config);
    if (mode === 'off') return { mode, refreshes: 0, others: 0, held: 0 };

    const refreshes = expired(
      Prisma.sql`a."action" = ${REFRESH_ACTION}`,
      daysBefore(now, refreshDays),
    );
    const others = expired(
      Prisma.sql`a."action" <> ${REFRESH_ACTION}`,
      monthsBefore(now, months),
    );
    const held = isHeld(now);

    await this.warnAboutEndingHolds(now);
    const heldCount = await this.count(
      Prisma.sql`((${refreshes}) OR (${others})) AND ${held}`,
    );
    const apply = (rows: Prisma.Sql) => {
      const where = Prisma.sql`${rows} AND NOT ${held}`;
      return mode === 'delete' ? this.delete(where) : this.count(where);
    };
    const result = {
      mode,
      refreshes: await apply(refreshes),
      others: await apply(others),
      held: heldCount,
    };
    // Counts only: these rows hold IP addresses and device details.
    this.logger.log(
      `${mode === 'delete' ? 'Deleted' : 'Dry run: would delete'} ` +
        `${result.refreshes} session refresh and ${result.others} other ` +
        `security records; ${result.held} kept by a hold`,
    );
    return result;
  }

  private async count(where: Prisma.Sql): Promise<number> {
    const [row] = await this.prisma.$queryRaw<{ count: number }[]>`
      SELECT COUNT(*)::int AS count FROM "auditLog" a WHERE ${where}`;
    return row.count;
  }

  /**
   * Each batch is one statement that commits by itself, so an interrupted run
   * keeps its progress and the next one carries on. SKIP LOCKED lets runs on
   * several servers work side by side without waiting or counting a row twice.
   */
  private async delete(where: Prisma.Sql): Promise<number> {
    let total = 0;
    for (;;) {
      const deleted = await this.prisma.$executeRaw`
        DELETE FROM "auditLog" WHERE "id" IN (
          SELECT a."id" FROM "auditLog" a
          WHERE ${where}
          ORDER BY a."createdAt"
          LIMIT ${BATCH_SIZE}
          FOR UPDATE SKIP LOCKED
        )`;
      total += deleted;
      if (deleted < BATCH_SIZE) return total;
      await new Promise((resolve) => setTimeout(resolve, BATCH_PAUSE_MS));
    }
  }

  /** Records can't be recovered once a hold lapses, so say so beforehand. */
  private async warnAboutEndingHolds(now: Date): Promise<void> {
    const ending = await this.prisma.auditLogHold.count({
      where: { endsAt: { gt: now, lte: daysBefore(now, -HOLD_WARNING_DAYS) } },
    });
    if (ending === 0) return;
    const message = `Security record holds ending within ${HOLD_WARNING_DAYS} days`;
    this.logger.warn(`${message}: ${ending}`);
    Sentry.captureMessage(message, { level: 'warning', extra: { ending } });
  }
}

/** `createdAt` is a UTC timestamp without a zone, so compare it with one. */
function utc(date: Date): Prisma.Sql {
  return Prisma.sql`${date.toISOString()}::timestamp`;
}

function expired(kind: Prisma.Sql, cutoff: Date): Prisma.Sql {
  return Prisma.sql`${kind} AND a."createdAt" < ${utc(cutoff)}`;
}

/**
 * Deleting an account clears `userId` but not `resourceId`, so a hold on a
 * user checks both. An empty hold field matches every row.
 */
function isHeld(now: Date): Prisma.Sql {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM "auditLogHold" h
    WHERE h."endsAt" > ${utc(now)}
      AND (h."userId" IS NULL OR h."userId" = a."userId" OR h."userId" = a."resourceId")
      AND (h."ipAddress" IS NULL OR h."ipAddress" = a."ipAddress")
  )`;
}
