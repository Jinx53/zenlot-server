import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RECEIPT_STATUS as S } from './import.constants';
import { ImportStorage } from './storage/import-storage';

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

  async purgeUser(userId: string): Promise<void> {
    await this.prisma.importReceipt.updateMany({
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
    const withObjects = await this.prisma.importReceipt.findMany({
      where: { userId, storageKey: { not: null } },
      select: { id: true, storageKey: true },
    });
    for (const r of withObjects) {
      await this.storage.delete(r.storageKey!);
      await this.prisma.importReceipt.update({
        where: { id: r.id },
        data: { storageKey: null, storageDeletedAt: new Date() },
      });
    }
  }
}
