import { Logger } from '@nestjs/common';
import { Prisma } from '../../prisma/generated/prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import type { PostTradeGradingService } from '../evaluation/post-trade-grading.service';

const logger = new Logger('ImportRegrade');

/**
 * Whether a trade has been graded (SCRUM-94 review). A broker link, and its
 * Undo, replace a trade's exit and realized R; only a graded trade then needs
 * its grade brought back in line. Read inside the change's transaction, which
 * also sets the item's `regradePending` marker.
 */
export async function hasGrade(
  tx: Prisma.TransactionClient,
  userId: string,
  tradeId: string,
): Promise<boolean> {
  const [grades, verdicts] = await Promise.all([
    tx.executionGrade.count({ where: { userId, tradeId } }),
    tx.tradeVerdict.count({ where: { userId, tradeId } }),
  ]);
  return grades + verdicts > 0;
}

/**
 * Re-grades every item still marked `regradePending`, one transaction each:
 * the marker clears only together with a new execution grade and verdict, so
 * a crash or a failed write leaves it set for the next run (after a commit,
 * after an Undo, and on the import dispatcher's minute tick). No coaching is
 * enqueued. Never throws.
 */
export async function drainPendingRegrades(
  prisma: PrismaService,
  grading: Pick<PostTradeGradingService, 'regradeSilently'>,
  where: Prisma.importItemWhereInput = {},
  take = 50,
): Promise<number> {
  let regraded = 0;
  const pending = await prisma.importItem
    .findMany({
      where: { ...where, regradePending: true },
      select: {
        id: true,
        tradeId: true,
        receipt: { select: { userId: true } },
      },
      orderBy: { updatedAt: 'asc' },
      take,
    })
    .catch((error: unknown) => {
      logger.error('Listing pending re-grades failed', error as Error);
      return [];
    });
  for (const item of pending) {
    try {
      await prisma.$transaction(async (tx) => {
        const claimed = await tx.importItem.updateMany({
          where: { id: item.id, regradePending: true },
          data: { regradePending: false },
        });
        if (claimed.count !== 1 || !item.tradeId) return;
        // A trade deleted since then has no grade left to fix.
        if (
          await grading.regradeSilently(tx, item.receipt.userId, item.tradeId)
        ) {
          regraded++;
        }
      });
    } catch (error) {
      logger.error(`Re-grading import item ${item.id} failed`, error as Error);
    }
  }
  return regraded;
}
