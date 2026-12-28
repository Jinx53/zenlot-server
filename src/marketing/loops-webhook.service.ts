import { createHash } from 'node:crypto';
import {
  BadRequestException,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { isUUID } from 'class-validator';
import { PrismaClient } from '../../prisma/generated/prisma/client';
import { BACKGROUND_PRISMA } from '../prisma/background-prisma';
import { MarketingWebhookConfig } from './marketing-config';
import { SignedWebhook } from './loops-webhook-signature';

const GLOBAL_REVOKE = 'contact.unsubscribed';
const DELETED = 'contact.deleted';
const LIST_REVOKE = 'contact.mailingList.unsubscribed';
const RECEIPT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

interface Revocation {
  userId: string;
  contactId: string;
  emailFingerprint: string;
  eventTime: number;
  product: boolean;
  tips: boolean;
  deleted: boolean;
}

/** Never consume positive membership events. Signed event membership is not
 * proof of user intent (a team/API operation can also cause it).
 */
function revocation(
  payload: unknown,
  config: MarketingWebhookConfig,
): Revocation | null {
  const event = object(payload);
  if (!event || typeof event.eventName !== 'string')
    throw new BadRequestException('Invalid webhook event');
  if (![GLOBAL_REVOKE, DELETED, LIST_REVOKE].includes(event.eventName))
    return null;
  const contact = object(event.contactIdentity);
  if (
    !contact ||
    typeof contact.id !== 'string' ||
    !contact.id ||
    contact.id.length > 256 ||
    typeof contact.email !== 'string' ||
    !contact.email ||
    contact.email.length > 256 ||
    (contact.userId !== null && typeof contact.userId !== 'string') ||
    event.webhookSchemaVersion !== '1.0.0' ||
    typeof event.eventTime !== 'number' ||
    !Number.isSafeInteger(event.eventTime) ||
    event.eventTime <= 0 ||
    event.eventTime > Math.floor(Date.now() / 1000) + 300
  )
    throw new BadRequestException('Invalid webhook event');
  const prefix = `zenlot-${config.environment}:`;
  if (typeof contact.userId !== 'string' || !contact.userId.startsWith(prefix))
    return null;
  const userId = contact.userId.slice(prefix.length);
  if (
    !isUUID(userId) ||
    (config.testUserIds && !config.testUserIds.includes(userId))
  )
    return null;
  const list = object(event.mailingList);
  if (event.eventName === LIST_REVOKE && typeof list?.id !== 'string')
    throw new BadRequestException('Invalid webhook event');
  const product =
    event.eventName !== LIST_REVOKE || list?.id === config.productList;
  const tips = event.eventName !== LIST_REVOKE || list?.id === config.tipsList;
  if (!product && !tips) return null;
  return {
    userId,
    contactId: contact.id,
    emailFingerprint: sha256(contact.email.trim().toLowerCase()),
    eventTime: event.eventTime,
    product,
    tips,
    deleted: event.eventName === DELETED,
  };
}

@Injectable()
export class LoopsWebhookService {
  constructor(@Inject(BACKGROUND_PRISMA) private readonly db: PrismaClient) {}

  async process(
    config: MarketingWebhookConfig,
    event: SignedWebhook,
  ): Promise<void> {
    const revoke = revocation(event.payload, config);
    if (!revoke) return;
    // Signed ID deduplication + atomic preference change. A transaction or CAS
    // failure rolls back the receipt so provider retries remain valid.
    await this.db.$transaction(async (tx) => {
      const row = await tx.marketingConsent.findUnique({
        where: { userId: revoke.userId },
      });
      if (
        !row?.createAttemptedAt ||
        row.emailFingerprint !== revoke.emailFingerprint ||
        (row.providerContactId && row.providerContactId !== revoke.contactId) ||
        // Old negative events from before this contact's origin aren't valid
        // for a later identity. Within this epoch, all revocations are monotonic.
        revoke.eventTime <
          Math.floor(row.createAttemptedAt.getTime() / 1000) - 300
      )
        return;
      const receipt = await tx.marketingWebhookReceipt.createMany({
        data: { eventIdDigest: sha256(event.id) },
        skipDuplicates: true,
      });
      if (!receipt.count) return;
      const now = new Date();
      const product = revoke.product && row.productUpdates;
      const tips = revoke.tips && row.tradingTips;
      const block =
        revoke.deleted && !row.needsDeletion && row.syncState !== 'blocked';
      if (product || tips || block) {
        const updated = await tx.marketingConsent.updateMany({
          where: { userId: row.userId, revision: row.revision },
          data: {
            ...(product
              ? { productUpdates: false, productUpdatesRevokedAt: now }
              : {}),
            ...(tips ? { tradingTips: false, tradingTipsRevokedAt: now } : {}),
            revision: { increment: 1 },
            providerContactId: row.providerContactId ?? revoke.contactId,
            // If account cleanup is already pending, never discard its due
            // marker until remote absence is verified. Deleted live-account
            // contacts are blocked permanently, never recreated.
            syncState: block ? 'blocked' : 'pending',
            nextSyncAt: block ? null : now,
            failureCount: 0,
          },
        });
        if (updated.count !== 1)
          throw new ServiceUnavailableException('Webhook reconciliation retry');
      }
      // Bounded expiration: only signed revocations for owned contacts create
      // receipts. 30 days exceeds the documented retry window (~28 h).
      const expired = await tx.marketingWebhookReceipt.findMany({
        where: {
          receivedAt: { lt: new Date(Date.now() - RECEIPT_RETENTION_MS) },
        },
        select: { eventIdDigest: true },
        take: 50,
      });
      if (expired.length)
        await tx.marketingWebhookReceipt.deleteMany({
          where: { eventIdDigest: { in: expired.map((r) => r.eventIdDigest) } },
        });
    });
  }
}
