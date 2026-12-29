import { Logger } from '@nestjs/common';
import { Prisma } from '../../prisma/generated/prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import type { PostTradeGradingService } from '../evaluation/post-trade-grading.service';

const logger = new Logger('ImportRegrade');

/**
 * A broker link (and its Undo) replaces a graded manual trade's exit and
 * realized R. Its execution grade and verdict were computed from the old
 * result, so reports would keep the old outcome (SCRUM-94 review). Grades are
 * append-only and the newest is read, so re-grading each such trade once
 * after the change brings them back in line. Trades never graded stay
 * ungraded. Best-effort: never throws.
 */
export async function regradeChangedTrades(
  prisma: PrismaService,
  grading: Pick<PostTradeGradingService, 'gradeClosedTrade'>,
  userId: string,
  receiptId: string,
  disposition: 'linked' | 'undone',
): Promise<number> {
  let regraded = 0;
  try {
    const items = await prisma.importItem.findMany({
      where: {
        receiptId,
        disposition,
        tradeId: { not: null },
        // Only rows that changed an existing manual trade's result.
        priorValues: { not: Prisma.DbNull },
      },
      select: { tradeId: true, updatedAt: true },
    });
    if (items.length === 0) return 0;
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { language: true },
    });
    for (const item of items) {
      const tradeId = item.tradeId!;
      const latest = await prisma.tradeVerdict.findFirst({
        where: { userId, tradeId },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      const grade = await prisma.executionGrade.findFirst({
        where: { userId, tradeId },
        orderBy: { gradedAt: 'desc' },
        select: { gradedAt: true },
      });
      const gradedAt = [latest?.createdAt, grade?.gradedAt]
        .filter((d): d is Date => !!d)
        .sort((a, b) => b.getTime() - a.getTime())[0];
      // Never graded, or already re-graded after this change (a retried run).
      if (!gradedAt || gradedAt.getTime() >= item.updatedAt.getTime()) continue;
      await grading.gradeClosedTrade(userId, tradeId, user?.language ?? 'en');
      regraded++;
    }
  } catch (error) {
    logger.error(
      `Re-grading after receipt ${receiptId} failed`,
      error as Error,
    );
  }
  return regraded;
}
