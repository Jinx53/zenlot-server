import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Optional,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import {
  Prisma,
  type journalAttachment,
  type PrismaClient,
} from '../../prisma/generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { BACKGROUND_PRISMA } from '../prisma/background-prisma';
import { lockAccountCurrency } from '../risk/account-currency-integrity';
import { AttachmentOwnerDto, AttachmentUploadDto } from './attachment.dto';
import {
  ATTACHMENT_MIME,
  DOWNLOAD_URL_SECONDS,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
  matchesFileSignature,
  STORAGE,
  UPLOAD_URL_SECONDS,
} from './attachment-storage';
import type { AttachmentStorage } from './attachment-storage';

const DAY = 24 * 60 * 60 * 1000;
const MAX_PENDING = 20;
const MAX_PREINIT_CANCELLATIONS = 100;
function invalidFilename(filename: string): boolean {
  if (!filename.trim() || filename.length > 255) return true;
  return [...filename].some((char) => {
    const value = char.codePointAt(0)!;
    return value < 32 || value === 127 || (value >= 0xd800 && value <= 0xdfff);
  });
}

const publicMetadata = (row: journalAttachment) => ({
  id: row.id,
  filename: row.filename,
  contentType: row.contentType,
  byteSize: row.byteSize,
  createdAt: row.createdAt,
});

function notFound() {
  return new NotFoundException('Attachment not found');
}

function parentUnavailable() {
  return new NotFoundException({
    code: 'ATTACHMENT_TARGET_UNAVAILABLE',
    message: 'The journal or trade is no longer available.',
  });
}

function capExceeded() {
  return new BadRequestException({
    code: 'ATTACHMENT_LIMIT',
    message: 'A journal or trade can have at most 10 attachments.',
  });
}

function fileTooLarge() {
  return new BadRequestException({
    code: 'ATTACHMENT_TOO_LARGE',
    message: 'Attachments must be at most 10 MB.',
  });
}

function invalidFile() {
  return new BadRequestException({
    code: 'ATTACHMENT_INVALID_FILE',
    message: 'The file type or size does not match the selected file.',
  });
}

function expiredUpload() {
  return new ConflictException({
    code: 'ATTACHMENT_UPLOAD_EXPIRED',
    message: 'The upload is no longer available. Retry or reselect the file.',
  });
}

function unavailable() {
  return new ServiceUnavailableException({
    code: 'ATTACHMENT_STORAGE_UNAVAILABLE',
    message: 'Attachment storage is temporarily unavailable. Retry the upload.',
  });
}

// Serialize only the initial insertion and cancellation of an otherwise
// missing UUID. Acquire this before any monetary user lock, never vice versa.
async function lockAttemptId(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${id}, 86))::text AS locked`;
}

function ownerWhere(dto: AttachmentOwnerDto) {
  if (Boolean(dto.tradeId) === Boolean(dto.journalId))
    throw new BadRequestException('Choose one attachment owner.');
  return dto.tradeId
    ? { tradeId: dto.tradeId, journalId: null }
    : { journalId: dto.journalId!, tradeId: null };
}

@Injectable()
export class AttachmentsService {
  private readonly logger = new Logger(AttachmentsService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @Inject(STORAGE) private readonly storage: AttachmentStorage,
    @Optional()
    @Inject(BACKGROUND_PRISMA)
    private readonly verificationPrisma?: PrismaClient,
  ) {}

  async uploadUrl(userId: string, dto: AttachmentUploadDto) {
    if (this.config.get<string>('ATTACHMENT_UPLOADS_ENABLED') !== 'true') {
      throw new ServiceUnavailableException({
        code: 'ATTACHMENT_UPLOADS_DISABLED',
        message: 'Attachment uploads are currently paused.',
      });
    }
    if (!ATTACHMENT_MIME.some((type) => type === dto.contentType))
      throw invalidFile();
    if (dto.byteSize > MAX_ATTACHMENT_BYTES) throw fileTooLarge();
    if (
      !Number.isInteger(dto.byteSize) ||
      dto.byteSize <= 0 ||
      invalidFilename(dto.filename)
    )
      throw invalidFile();

    const attemptId = dto.id.toLowerCase();
    const prior = await this.prisma.journalAttachment.findUnique({
      where: { id: attemptId },
    });
    if (!prior) {
      try {
        // Lock the user only for a new attempt (concurrent pending cap). Do not
        // wait on existing attempt row locks while holding this monetary lock.
        await this.prisma.$transaction(async (tx) => {
          await lockAttemptId(tx, attemptId);
          if (
            await tx.retiredAttachmentAttempt.findUnique({
              where: { id: attemptId },
            })
          )
            throw expiredUpload();
          await lockAccountCurrency(tx, userId);
          const cancelled = await tx.attachmentCancellation.findFirst({
            where: { userId, attemptId, expiresAt: { gt: new Date() } },
            select: { attemptId: true },
          });
          if (cancelled) throw expiredUpload();
          // Once capped, do not allow a fresh attempt that may be an unrecorded
          // cancel-before-init race. Existing attempts can still be retried.
          if (
            (await tx.attachmentCancellation.count({
              where: { userId, expiresAt: { gt: new Date() } },
            })) >= MAX_PREINIT_CANCELLATIONS
          ) {
            throw new BadRequestException({
              code: 'ATTACHMENT_LIMIT',
              message:
                'Too many canceled uploads. Wait before starting another attachment.',
            });
          }
          if (
            await tx.journalAttachment.findUnique({
              where: { id: attemptId },
              select: { id: true },
            })
          )
            return;
          if (
            (await tx.journalAttachment.count({
              where: { userId, status: 'pending' },
            })) >= MAX_PENDING
          ) {
            throw new BadRequestException({
              code: 'ATTACHMENT_LIMIT',
              message:
                'Too many unfinished attachments. Remove or finish an upload first.',
            });
          }
          const objectKey = `users/${userId}/attachments/${randomUUID()}`;
          await tx.journalAttachment.create({
            data: {
              id: attemptId,
              userId,
              filename: dto.filename,
              contentType: dto.contentType,
              byteSize: dto.byteSize,
              objectKey,
              uploadKey: `${objectKey}/pending`,
              uploadExpiresAt: new Date(),
            },
          });
        });
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        )
          throw notFound();
        throw error;
      }
    }
    // Renewal and signing do not hold the account lock; a verifier may be
    // using this attempt's row lock, but cannot delay unrelated trade closing.
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "journalAttachment" WHERE id = ${attemptId} AND "userId" = ${userId} FOR UPDATE`;
        const row = await tx.journalAttachment.findFirst({
          where: { id: attemptId, userId },
        });
        if (!row) {
          if (
            await tx.retiredAttachmentAttempt.findUnique({
              where: { id: attemptId },
            })
          )
            throw expiredUpload();
          throw notFound();
        }
        if (
          row.filename !== dto.filename ||
          row.byteSize !== dto.byteSize ||
          row.contentType !== dto.contentType
        ) {
          throw new ConflictException(
            'The attachment attempt belongs to a different file.',
          );
        }
        if (row.status === 'ready')
          return { ...publicMetadata(row), status: 'ready' as const };
        if (Date.now() - row.createdAt.getTime() >= DAY) throw expiredUpload();
        if (row.verifiedAt)
          return { ...publicMetadata(row), status: 'uploaded' as const };

        let uploadUrl: string;
        try {
          uploadUrl = await this.storage.signUpload(
            row.uploadKey,
            row.contentType,
            row.byteSize,
          );
        } catch {
          throw unavailable();
        }
        await tx.journalAttachment.update({
          where: { id: row.id },
          data: {
            uploadExpiresAt: new Date(
              Date.now() + (UPLOAD_URL_SECONDS + 10) * 1000,
            ),
          },
        });
        return {
          ...publicMetadata(row),
          status: 'pending' as const,
          uploadUrl,
          uploadHeaders: { 'Content-Type': row.contentType },
        };
      },
      // Accelerate rejects interactive transactions over 15s (P6005).
      { timeout: 15_000 },
    );
  }

  /** Parent row locks serialize finalization with trade or journal deletion.
   * For trade attachments this also serializes with Keep note. */
  private async lockParent(
    tx: Prisma.TransactionClient,
    userId: string,
    owner: ReturnType<typeof ownerWhere>,
  ) {
    const rows = owner.tradeId
      ? await tx.$queryRaw<
          { id: string }[]
        >`SELECT id FROM "trade" WHERE id = ${owner.tradeId} AND "userId" = ${userId} FOR UPDATE`
      : await tx.$queryRaw<
          { id: string }[]
        >`SELECT id FROM "journal" WHERE id = ${owner.journalId} AND "userId" = ${userId} AND "tradeId" IS NULL FOR UPDATE`;
    if (!rows.length) throw parentUnavailable();
  }

  async complete(userId: string, id: string, dto: AttachmentOwnerDto) {
    id = id.toLowerCase();
    const owner = ownerWhere(dto);
    // Verification locks only the pending attachment. The user and its trade
    // stay available for monetary/close or note writes during storage I/O.
    // A verified copy is immutable (no client PUT for its key); after a lost
    // response or failed parent publish, the retry uses these verified bytes.
    const verificationDb = this.verificationPrisma ?? this.prisma;
    const initial = await verificationDb.journalAttachment.findFirst({
      where: { id, userId },
      select: { status: true, verifiedAt: true },
    });
    if (!initial) throw notFound();
    // A CopyObject timeout is ambiguous: it could still finish server-side.
    // Every possible copy gets a fresh immutable destination, reserved for
    // delayed deletion BEFORE the network call. Never re-use a candidate on
    // retry. The durable reservation survives transaction rollback.
    const candidateKey =
      initial.status === 'pending' && !initial.verifiedAt
        ? `users/${userId}/attachments/${randomUUID()}`
        : undefined;
    if (candidateKey) {
      await verificationDb.attachmentDeletion.create({
        data: {
          objectKey: candidateKey,
          notBefore: new Date(Date.now() + DAY),
        },
      });
    }
    let copyAttempted = false;
    try {
      await verificationDb.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "journalAttachment"
        WHERE id = ${id} AND "userId" = ${userId} AND status = 'pending' AND "verifiedAt" IS NULL FOR UPDATE`;
          const row = await tx.journalAttachment.findFirst({
            where: { id, userId },
          });
          if (!row) throw notFound();
          if (row.status === 'ready') return;
          if (Date.now() - row.createdAt.getTime() >= DAY)
            throw expiredUpload();
          if (row.verifiedAt) return;
          if (!candidateKey) throw unavailable();
          // Cheap preflight avoids storage traffic for a foreign/deleted target.
          // It is intentionally unlocked here; rechecked under lock before publish.
          const parent = owner.tradeId
            ? await tx.trade.findFirst({
                where: { id: owner.tradeId, userId },
                select: { id: true },
              })
            : await tx.journal.findFirst({
                where: { id: owner.journalId!, userId, tradeId: null },
                select: { id: true },
              });
          if (!parent) throw parentUnavailable();

          let invalid = false;
          let oversized = false;
          try {
            const staged = await this.storage.head(row.uploadKey);
            if (!staged) throw expiredUpload();
            oversized = staged.byteSize > MAX_ATTACHMENT_BYTES;
            invalid = staged.byteSize !== row.byteSize;
            if (!invalid && !oversized) {
              copyAttempted = true;
              await this.storage.promote(
                row.uploadKey,
                candidateKey,
                staged.etag,
                row.contentType,
                row.filename,
              );
              const ready = await this.storage.head(candidateKey);
              oversized = !!ready && ready.byteSize > MAX_ATTACHMENT_BYTES;
              invalid =
                !ready ||
                ready.byteSize !== row.byteSize ||
                !matchesFileSignature(
                  await this.storage.prefix(candidateKey),
                  row.contentType,
                );
            }
          } catch (error) {
            if (error instanceof ConflictException) throw error;
            this.logger.warn('attachment_verify_storage_error');
            throw unavailable();
          }
          if (invalid || oversized) {
            this.logger.warn(
              oversized
                ? 'attachment_verify_size_rejected'
                : 'attachment_verify_type_rejected',
            );
            try {
              await this.storage.delete(row.uploadKey);
              await this.storage.delete(candidateKey);
            } catch {
              /* durable pending record remains for cleanup */
            }
            throw oversized ? fileTooLarge() : invalidFile();
          }
          await tx.journalAttachment.update({
            where: { id, userId, status: 'pending' },
            data: { verifiedAt: new Date(), objectKey: candidateKey },
          });
          // Publication of the verified key and cancellation of its orphan
          // reservation commit together. Retire the previous placeholder/key.
          await tx.attachmentDeletion.deleteMany({
            where: { objectKey: candidateKey },
          });
          await tx.attachmentDeletion.upsert({
            where: { objectKey: row.objectKey },
            create: { objectKey: row.objectKey, notBefore: new Date() },
            update: {},
          });
        },
        { timeout: 25000 },
      );
    } finally {
      if (candidateKey && !copyAttempted) {
        // No storage operation could have created this key. If DB unavailable,
        // harmlessly let the delayed orphan sweep remove the unused reservation.
        try {
          await verificationDb.attachmentDeletion.deleteMany({
            where: { objectKey: candidateKey },
          });
        } catch {
          this.logger.warn('attachment_unused_candidate_cleanup_deferred');
        }
      }
    }

    // Publish and owner cap are short DB-only operations. Guard again against
    // a deleted parent, removal/expiry of the pending record, or late Keep note.
    return this.prisma.$transaction(async (tx) => {
      await lockAccountCurrency(tx, userId);
      const row = await tx.journalAttachment.findFirst({
        where: { id, userId },
      });
      if (!row) throw notFound();
      if (row.status === 'ready') {
        if (row.tradeId !== owner.tradeId || row.journalId !== owner.journalId)
          throw new ConflictException(
            'The attachment is already attached to another entry.',
          );
        return publicMetadata(row);
      }
      if (!row.verifiedAt || Date.now() - row.createdAt.getTime() >= DAY)
        throw expiredUpload();
      await this.lockParent(tx, userId, owner);
      if (
        (await tx.journalAttachment.count({
          where: { ...owner, userId, status: 'ready' },
        })) >= MAX_ATTACHMENTS
      )
        throw capExceeded();
      const saved = await tx.journalAttachment.update({
        where: { id, userId, status: 'pending' },
        data: { ...owner, status: 'ready' },
      });
      await tx.attachmentDeletion.upsert({
        where: { objectKey: row.uploadKey },
        create: {
          objectKey: row.uploadKey,
          notBefore: new Date(row.uploadExpiresAt.getTime() + 10 * 60 * 1000),
        },
        update: {},
      });
      return publicMetadata(saved);
    });
  }

  async list(userId: string, dto: AttachmentOwnerDto) {
    const owner = ownerWhere(dto);
    // The resource must exist and be owned, even when no files.
    const parent = owner.tradeId
      ? await this.prisma.trade.findFirst({
          where: { id: owner.tradeId, userId },
          select: { id: true },
        })
      : await this.prisma.journal.findFirst({
          where: { id: owner.journalId!, userId, tradeId: null },
          select: { id: true },
        });
    if (!parent) throw parentUnavailable();
    const rows = await this.prisma.journalAttachment.findMany({
      where: { ...owner, userId, status: 'ready' },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map(publicMetadata);
  }

  async download(userId: string, id: string) {
    id = id.toLowerCase();
    const row = await this.prisma.journalAttachment.findFirst({
      where: {
        id,
        userId,
        status: 'ready',
        OR: [{ trade: { userId } }, { journal: { userId, tradeId: null } }],
      },
    });
    if (!row) throw notFound();
    try {
      return {
        url: await this.storage.signDownload(row.objectKey),
        expiresAt: new Date(Date.now() + DOWNLOAD_URL_SECONDS * 1000),
      };
    } catch {
      throw unavailable();
    }
  }

  async remove(userId: string, id: string) {
    id = id.toLowerCase();
    const removed = await this.prisma.$transaction(async (tx) => {
      await lockAttemptId(tx, id);
      const row = await tx.journalAttachment.findUnique({
        where: { id },
        select: { userId: true },
      });
      if (!row) {
        // Cancellation may win before insertion. Keep a short-lived owner-local
        // record, NOT a permanent/other-account tombstone for an arbitrary UUID.
        // The user lock serializes the cap with new attempt creation; the
        // attempt lock serializes the cancellation with issuance of this ID.
        if (await tx.retiredAttachmentAttempt.findUnique({ where: { id } }))
          return false;
        await lockAccountCurrency(tx, userId);
        const now = new Date();
        const current = await tx.attachmentCancellation.findUnique({
          where: { userId_attemptId: { userId, attemptId: id } },
        });
        if (current && current.expiresAt > now) return false;
        await tx.attachmentCancellation.deleteMany({
          where: { userId, expiresAt: { lte: now } },
        });
        if (
          (await tx.attachmentCancellation.count({
            where: { userId, expiresAt: { gt: now } },
          })) < MAX_PREINIT_CANCELLATIONS
        ) {
          await tx.attachmentCancellation.create({
            data: {
              userId,
              attemptId: id,
              expiresAt: new Date(now.getTime() + DAY),
            },
          });
        }
        return false;
      }
      if (row.userId !== userId) return false;
      await tx.journalAttachment.deleteMany({ where: { id, userId } });
      return true;
    });
    if (!removed) throw notFound();
    return { deleted: true as const };
  }
}
