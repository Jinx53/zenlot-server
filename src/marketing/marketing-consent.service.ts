import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomUUID } from 'node:crypto';
import {
  marketingConsent,
  PrismaClient,
} from '../../prisma/generated/prisma/client';
import { BACKGROUND_PRISMA } from '../prisma/background-prisma';
import {
  MarketingConfig,
  marketingConfig,
  canGrantMarketing,
} from './marketing-config';
import { LoopsContact, LoopsContactClient } from './loops-contact.client';
import { UpdateMarketingConsentDto } from './update-marketing-consent.dto';

const NOTICE_VERSION = 'marketing-consent-v1';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const RECHECK = 60 * MINUTE;

type Choice = Pick<marketingConsent, 'productUpdates' | 'tradingTips'>;
type Account = {
  email: string;
  emailVerified: boolean;
  deletedAt: Date | null;
  deleteScheduledFor: Date | null;
};

const accountSelect = {
  email: true,
  emailVerified: true,
  deletedAt: true,
  deleteScheduledFor: true,
} as const;

function active(user: Account | null): user is Account {
  return !!user?.emailVerified && !user.deletedAt && !user.deleteScheduledFor;
}

function fingerprint(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
}

function externalId(config: MarketingConfig, userId: string): string {
  return `zenlot-${config.environment}:${userId}`;
}

function ownContact(
  config: MarketingConfig,
  row: marketingConsent,
  contact: LoopsContact,
): boolean {
  return (
    contact.userId === externalId(config, row.userId) &&
    fingerprint(contact.email) === row.emailFingerprint &&
    (!row.providerContactId || row.providerContactId === contact.id)
  );
}

function any(choice: Choice): boolean {
  return choice.productUpdates || choice.tradingTips;
}

@Injectable()
export class MarketingConsentService {
  private readonly logger = new Logger(MarketingConsentService.name);
  constructor(
    @Inject(BACKGROUND_PRISMA) private readonly db: PrismaClient,
    private readonly config: ConfigService,
    private readonly loops: LoopsContactClient,
  ) {}

  async get(userId: string) {
    const [user, row] = await Promise.all([
      this.db.user.findUnique({ where: { id: userId }, select: accountSelect }),
      this.db.marketingConsent.findUnique({ where: { userId } }),
    ]);
    return this.view(userId, user, row);
  }

  private view(
    userId: string,
    user: Account | null,
    row: marketingConsent | null,
  ) {
    const enabled = canGrantMarketing(marketingConfig(this.config), userId);
    const valid =
      active(user) && !!row && row.emailFingerprint === fingerprint(user.email);
    return {
      enabled,
      eligible: active(user),
      noticeVersion: NOTICE_VERSION,
      revision: row?.revision ?? 0,
      productUpdates: valid && row.productUpdates,
      tradingTips: valid && row.tradingTips,
      syncState: row?.syncState ?? 'not-requested',
      // Loops update is an unconditional upsert. Until a safer rejoin/add-topic
      // flow is verified, first explicit choice only; revocations always work.
      canAddChoices:
        enabled &&
        active(user) &&
        !row?.createAttemptedAt &&
        !row?.needsDeletion &&
        row?.syncState !== 'blocked' &&
        row?.syncState !== 'action-required',
    };
  }

  async update(userId: string, dto: UpdateMarketingConsentDto) {
    if (dto.productUpdates === undefined && dto.tradingTips === undefined)
      throw new BadRequestException(
        'Choose at least one marketing preference.',
      );
    // Lock user first (matching account change/delete trigger order); consent
    // revision catches stale clients without losing a simultaneous revocation.
    return this.db.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Account[]>`
        SELECT "email", "emailVerified", "deletedAt", "deleteScheduledFor"
        FROM "user" WHERE "id" = ${userId} FOR UPDATE
      `;
      const user = locked[0] ?? null;
      const row = await tx.marketingConsent.findUnique({ where: { userId } });
      if (dto.revision !== (row?.revision ?? 0))
        throw new ConflictException('Marketing preferences changed. Reload.');
      const current = this.view(userId, user, row);
      const desired = {
        productUpdates: dto.productUpdates ?? current.productUpdates,
        tradingTips: dto.tradingTips ?? current.tradingTips,
      };
      const adds =
        (desired.productUpdates && !current.productUpdates) ||
        (desired.tradingTips && !current.tradingTips);
      if (adds) {
        if (!canGrantMarketing(marketingConfig(this.config), userId))
          throw new ServiceUnavailableException(
            'Marketing signup is unavailable.',
          );
        if (!active(user))
          throw new BadRequestException('Verify your current email first.');
        if (dto.noticeVersion !== NOTICE_VERSION)
          throw new BadRequestException(
            'Confirm the current marketing consent notice.',
          );
        if (!current.canAddChoices)
          throw new ConflictException(
            'Marketing re-subscription is not available yet.',
          );
        const matches = await tx.user.count({
          where: { email: { equals: user.email, mode: 'insensitive' } },
        });
        if (matches !== 1)
          throw new ConflictException(
            'Marketing signup is unavailable for this email.',
          );
      }
      if (
        desired.productUpdates === current.productUpdates &&
        desired.tradingTips === current.tradingTips
      )
        return current;
      const now = new Date();
      const data = {
        ...desired,
        emailFingerprint:
          adds && active(user)
            ? fingerprint(user.email)
            : row?.emailFingerprint,
        noticeVersion: adds ? NOTICE_VERSION : row?.noticeVersion,
        productUpdatesAt:
          adds && desired.productUpdates && !current.productUpdates
            ? now
            : row?.productUpdatesAt,
        tradingTipsAt:
          adds && desired.tradingTips && !current.tradingTips
            ? now
            : row?.tradingTipsAt,
        productUpdatesRevokedAt:
          current.productUpdates && !desired.productUpdates
            ? now
            : row?.productUpdatesRevokedAt,
        tradingTipsRevokedAt:
          current.tradingTips && !desired.tradingTips
            ? now
            : row?.tradingTipsRevokedAt,
        revision: (row?.revision ?? 0) + 1,
        syncState: 'pending',
        nextSyncAt: now,
        failureCount: 0,
      };
      let saved: marketingConsent;
      if (row) {
        const result = await tx.marketingConsent.updateMany({
          where: { userId, revision: row.revision },
          data,
        });
        if (result.count !== 1)
          throw new ConflictException('Marketing preferences changed. Reload.');
        saved = await tx.marketingConsent.findUniqueOrThrow({
          where: { userId },
        });
      } else {
        saved = await tx.marketingConsent.create({ data: { userId, ...data } });
      }
      return this.view(userId, user, saved);
    });
  }

  async processDue(): Promise<void> {
    const config = marketingConfig(this.config);
    if (!config) return;
    const now = new Date();
    const due = await this.db.marketingConsent.findMany({
      where: {
        ...(config.testMode ? { userId: { in: config.testUserIds } } : {}),
        nextSyncAt: { lte: now },
        OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
      },
      orderBy: [{ needsDeletion: 'desc' }, { nextSyncAt: 'asc' }],
      take: 5,
    });
    for (const candidate of due) {
      const token = randomUUID();
      const claimed = await this.db.marketingConsent.updateMany({
        where: {
          userId: candidate.userId,
          revision: candidate.revision,
          nextSyncAt: { lte: now },
          OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
        },
        data: { leaseToken: token, leaseUntil: new Date(Date.now() + MINUTE) },
      });
      if (claimed.count !== 1) continue;
      try {
        await this.reconcile(config, candidate.userId, token);
      } catch {
        // Never log the email, provider response, key, or request URL.
        // Retry at a capped rate. Do not drop a pending withdrawal/deletion on
        // provider failure; after repeated failures require operational review.
        const failures = candidate.failureCount + 1;
        const delay =
          failures >= 8
            ? DAY
            : Math.min(
                RECHECK,
                MINUTE * 2 ** Math.min(candidate.failureCount, 6),
              );
        if (failures === 8)
          this.logger.warn(
            'Marketing synchronization requires review; pause campaigns until clear.',
          );
        await this.db.marketingConsent.updateMany({
          where: {
            userId: candidate.userId,
            leaseToken: token,
            revision: candidate.revision,
          },
          data: {
            syncState: failures >= 8 ? 'action-required' : 'retry',
            failureCount: { increment: 1 },
            nextSyncAt: new Date(Date.now() + delay),
          },
        });
      } finally {
        await this.db.marketingConsent.updateMany({
          where: { userId: candidate.userId, leaseToken: token },
          data: { leaseToken: null, leaseUntil: null },
        });
      }
      // Conservative provider rate limit even when lookups are fast.
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
    }
  }

  private async reconcile(
    config: MarketingConfig,
    userId: string,
    token: string,
  ) {
    const row = await this.db.marketingConsent.findUnique({
      where: { userId },
    });
    if (!row || row.leaseToken !== token) return;
    const user = await this.db.user.findUnique({
      where: { id: userId },
      select: accountSelect,
    });
    const invalid =
      !active(user) || row.emailFingerprint !== fingerprint(user.email);
    if (row.needsDeletion || invalid) {
      await this.removeAccount(config, row, token, user === null);
      return;
    }
    if (!row.createAttemptedAt) {
      if (!any(row)) {
        await this.finish(row, token, {
          syncState: 'synced',
          nextSyncAt: null,
        });
        return;
      }
      await this.createFirst(config, row, token, user.email);
      return;
    }
    const contact = await this.loops.find(
      config,
      'userId',
      externalId(config, userId),
    );
    if (!contact || !ownContact(config, row, contact)) {
      await this.missingOrForeign(row, token, contact);
      return;
    }
    // Read-before-write; only false values are sent to an existing contact.
    // Both global and per-list provider opt-outs take precedence over local.
    const productUpdates =
      row.productUpdates &&
      contact.subscribed &&
      contact.mailingLists[config.productList] === true;
    const tradingTips =
      row.tradingTips &&
      contact.subscribed &&
      contact.mailingLists[config.tipsList] === true;
    const removeProduct =
      !row.productUpdates && contact.mailingLists[config.productList] === true;
    const removeTips =
      !row.tradingTips && contact.mailingLists[config.tipsList] === true;
    if (
      (removeProduct || removeTips || (!any(row) && contact.subscribed)) &&
      (await this.stillCurrent(row, token))
    ) {
      await this.loops.removeChoices(
        config,
        externalId(config, userId),
        removeProduct,
        removeTips,
        !any(row),
      );
      // Verify provider state on next sweep rather than assume success.
      await this.finish(row, token, {
        syncState: 'pending',
        nextSyncAt: new Date(Date.now() + MINUTE),
      });
      return;
    }
    const revoked =
      productUpdates !== row.productUpdates || tradingTips !== row.tradingTips;
    await this.finish(row, token, {
      productUpdates,
      tradingTips,
      ...(revoked ? { revision: { increment: 1 } } : {}),
      ...(row.productUpdates && !productUpdates
        ? { productUpdatesRevokedAt: new Date() }
        : {}),
      ...(row.tradingTips && !tradingTips
        ? { tradingTipsRevokedAt: new Date() }
        : {}),
      providerContactId: contact.id,
      syncState: 'synced',
      nextSyncAt: any({ productUpdates, tradingTips })
        ? new Date(Date.now() + RECHECK)
        : null,
    });
  }

  private async createFirst(
    config: MarketingConfig,
    row: marketingConsent,
    token: string,
    email: string,
  ) {
    if (!canGrantMarketing(config, row.userId)) {
      await this.block(row, token);
      return;
    }
    // Never import/claim an existing Loops contact by email or user ID.
    const byUser = await this.loops.find(
      config,
      'userId',
      externalId(config, row.userId),
    );
    const byEmail = await this.loops.find(config, 'email', email);
    if (byUser || byEmail) {
      await this.block(row, token);
      return;
    }
    // Mark before the network write. Even an ambiguous timeout or worker
    // crash must never cause another positive create after external deletion.
    const marked = await this.db.marketingConsent.updateMany({
      where: {
        userId: row.userId,
        revision: row.revision,
        leaseToken: token,
        createAttemptedAt: null,
      },
      data: {
        createAttemptedAt: new Date(),
        nextSyncAt: new Date(Date.now() + MINUTE),
      },
    });
    if (marked.count !== 1 || !(await this.stillCurrent(row, token))) return;
    await this.loops.create(
      config,
      externalId(config, row.userId),
      email,
      row.productUpdates,
      row.tradingTips,
    );
    // Verify through the next lookup. Do not retry creation.
  }

  private async removeAccount(
    config: MarketingConfig,
    row: marketingConsent,
    token: string,
    hardDeleted: boolean,
  ) {
    if (!row.createAttemptedAt) {
      if (hardDeleted) {
        await this.purge(row, token);
        return;
      }
      await this.finish(row, token, {
        productUpdates: false,
        tradingTips: false,
        emailFingerprint: null,
        needsDeletion: false,
        syncState: 'synced',
        nextSyncAt: null,
      });
      return;
    }
    const contact = await this.loops.find(
      config,
      'userId',
      externalId(config, row.userId),
    );
    if (contact && ownContact(config, row, contact)) {
      if (await this.stillCurrent(row, token))
        await this.loops.delete(config, externalId(config, row.userId));
      await this.finish(row, token, {
        syncState: 'pending',
        nextSyncAt: new Date(Date.now() + MINUTE),
      });
      return;
    }
    if (contact) {
      // Foreign record/identity conflict: never delete by unverified ownership.
      await this.block(row, token);
      return;
    }
    if (Date.now() - row.createAttemptedAt.getTime() < DAY) {
      await this.finish(row, token, {
        syncState: 'pending',
        nextSyncAt: new Date(Date.now() + RECHECK),
      });
      return;
    }
    if (hardDeleted) {
      await this.purge(row, token);
      return;
    }
    // Confirmed absent after the ambiguity window. Remove the identifying hash,
    // keep only the account UUID and prior attempt as a no-recreation tombstone.
    await this.finish(row, token, {
      productUpdates: false,
      tradingTips: false,
      emailFingerprint: null,
      providerContactId: null,
      needsDeletion: false,
      syncState: 'synced',
      nextSyncAt: null,
    });
  }

  private async purge(row: marketingConsent, token: string) {
    // Account UUID cannot be reused. Once remote absence is verified there is
    // no reason to retain a deleted account consent record.
    await this.db.marketingConsent.deleteMany({
      where: { userId: row.userId, revision: row.revision, leaseToken: token },
    });
  }

  private async missingOrForeign(
    row: marketingConsent,
    token: string,
    contact: LoopsContact | null,
  ) {
    if (
      !contact &&
      !row.providerContactId &&
      row.createAttemptedAt &&
      Date.now() - row.createAttemptedAt.getTime() < DAY
    ) {
      await this.finish(row, token, {
        syncState: 'retry',
        nextSyncAt: new Date(Date.now() + RECHECK),
      });
      return;
    }
    await this.block(row, token);
  }

  private async block(row: marketingConsent, token: string) {
    await this.finish(row, token, {
      productUpdates: false,
      tradingTips: false,
      revision: { increment: 1 },
      ...(row.productUpdates ? { productUpdatesRevokedAt: new Date() } : {}),
      ...(row.tradingTips ? { tradingTipsRevokedAt: new Date() } : {}),
      syncState: 'blocked',
      nextSyncAt: null,
    });
  }

  private async stillCurrent(row: marketingConsent, token: string) {
    const current = await this.db.marketingConsent.findUnique({
      where: { userId: row.userId },
      select: { leaseToken: true, revision: true, leaseUntil: true },
    });
    return (
      current?.leaseToken === token &&
      current.revision === row.revision &&
      !!current.leaseUntil &&
      current.leaseUntil.getTime() > Date.now()
    );
  }

  private async finish(
    row: marketingConsent,
    token: string,
    data: Parameters<PrismaClient['marketingConsent']['updateMany']>[0]['data'],
  ) {
    // A concurrent local opt-out/account change must not be overwritten by an
    // old provider response. Its due marker is retained for the next sweep.
    await this.db.marketingConsent.updateMany({
      where: { userId: row.userId, revision: row.revision, leaseToken: token },
      data: { ...data, failureCount: 0 },
    });
  }
}
