import { Injectable } from '@nestjs/common';
import { Prisma } from '../../prisma/generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { RECEIPT_STATUS as S } from './import.constants';
import { ImportStorage } from './storage/import-storage';

const isDueForDeletion = (
  user:
    | { deletedAt: Date | null; deleteScheduledFor: Date | null }
    | null
    | undefined,
) =>
  !!user?.deletedAt &&
  !!user.deleteScheduledFor &&
  user.deleteScheduledFor <= new Date();

/**
 * Account deletion (TRD §4, §12): stop any receipt still in flight so no
 * worker commits for a user being deleted, then erase their raw objects
 * before the database cascade removes the receipts that point at them.
 */
@Injectable()
export class ImportAccountCleanupService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: ImportStorage,
  ) {}

  /**
   * Purges only an account that is still due for deletion: a stale job for a
   * restored account (or one that runs before its deadline) changes nothing.
   * The check and the cancel run under the user-row lock, so a restore either
   * lands first and is seen, or waits until the receipts are stopped.
   * Returns whether the account was purged.
   */
  async purgeUser(userId: string): Promise<boolean> {
    const due = await this.prisma.$transaction(async (tx) => {
      const [user] = await tx.$queryRaw<
        { deletedAt: Date | null; deleteScheduledFor: Date | null }[]
      >`
        SELECT "deletedAt", "deleteScheduledFor"
        FROM "user" WHERE "id" = ${userId} FOR NO KEY UPDATE
      `;
      if (!isDueForDeletion(user)) return false;
      await this.cancelActive(tx, userId);
      return true;
    });
    if (!due) return false;
    await this.deleteObjects(userId);
    return true;
  }

  private async cancelActive(tx: Prisma.TransactionClient, userId: string) {
    await tx.importReceipt.updateMany({
      where: {
        userId,
        status: {
          in: [
            S.uploading,
            S.queued,
            S.parsing,
            S.failedRetryable,
            S.previewReady,
            S.confirming,
          ],
        },
      },
      data: {
        status: S.cancelled,
        leaseOwner: null,
        leaseExpiresAt: null,
        version: { increment: 1 },
      },
    });
  }

  private async deleteObjects(userId: string) {
    const withObjects = await this.prisma.importReceipt.findMany({
      where: { userId, storageKey: { not: null } },
      select: { id: true, storageKey: true },
    });
    for (const r of withObjects) {
      // A restore that landed after the receipts were stopped keeps the rest.
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { deletedAt: true, deleteScheduledFor: true },
      });
      if (!isDueForDeletion(user)) return;
      await this.storage.delete(r.storageKey!);
      await this.prisma.importReceipt.update({
        where: { id: r.id },
        data: { storageKey: null, storageDeletedAt: new Date() },
      });
    }
  }
}
