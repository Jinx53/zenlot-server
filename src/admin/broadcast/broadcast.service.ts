import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import {
  adminBroadcast,
  Prisma,
  PrismaClient,
} from '../../../prisma/generated/prisma/client';
import { BACKGROUND_PRISMA } from '../../prisma/background-prisma';
import { NotificationsService } from '../../notifications/notifications.service';
import {
  assertBroadcastAccess,
  assertBroadcastAudience,
  broadcastTestAudienceAvailable,
  broadcastTestOnly,
  broadcastAdminAllowed,
  broadcastEnvironment,
  BroadcastEnvironment,
  broadcastPushEnabled,
} from './broadcast-config';
import { BroadcastConfirmDto, BroadcastPreviewDto } from './broadcast.dto';

const MAX_RECIPIENTS = 5000;
const MAX_ACTIVE_DRAFTS = 10;
const PREVIEW_TTL_MS = 10 * 60_000;
const MAX_SCHEDULE_MS = 30 * 24 * 60 * 60_000;
const MAX_LATE_MS = 24 * 60 * 60_000;
const LEASE_MS = 5 * 60_000;
const MAX_ATTEMPTS = 3;
const BATCH_SIZE = 25;
const activeUsers: Prisma.userWhereInput = {
  deletedAt: null,
  deleteScheduledFor: null,
  OR: [
    { notificationPreference: null },
    { notificationPreference: { is: { announcements: true } } },
  ],
};
type Actor = { id: string; role: string };
type AuditContext = { ipAddress?: string; userAgent?: string };

@Injectable()
export class BroadcastService {
  private readonly logger = new Logger(BroadcastService.name);
  constructor(
    @Inject(BACKGROUND_PRISMA) private readonly db: PrismaClient,
    private readonly config: ConfigService,
    private readonly notifications: NotificationsService,
  ) {}

  capabilities(actor: Actor, environment: string) {
    const active = assertBroadcastAccess(this.config, environment, actor);
    return {
      environment: active,
      pushEnabled: broadcastPushEnabled(this.config),
      testOnly: broadcastTestOnly(this.config),
      testAudienceAvailable: broadcastTestAudienceAvailable(
        this.config,
        active,
      ),
      maxRecipients: MAX_RECIPIENTS,
      maxScheduleDays: 30,
    };
  }

  private async audit(
    tx: Prisma.TransactionClient,
    actor: Actor,
    action: string,
    row: adminBroadcast,
    context: AuditContext,
  ) {
    // Do not store copies of message text or recipient identities in audit logs.
    await tx.auditLog.create({
      data: {
        userId: actor.id,
        action,
        resource: 'adminBroadcast',
        resourceId: row.id,
        changes: {
          environment: row.environment,
          channel: row.channel,
          audience: row.audience,
          recipientCount: row.recipientCount,
          scheduledAt: row.scheduledAt?.toISOString() ?? null,
        },
        ipAddress: context.ipAddress ?? 'Unavailable',
        userAgent: context.userAgent ?? 'Unknown',
      },
    });
  }

  private parseSchedule(value: string | undefined, now: Date): Date | null {
    if (!value) return null;
    const schedule = new Date(value);
    if (
      !Number.isFinite(schedule.getTime()) ||
      schedule.toISOString().replace('.000Z', 'Z') !==
        value.replace('.000Z', 'Z') ||
      schedule <= now ||
      schedule.getTime() > now.getTime() + MAX_SCHEDULE_MS
    )
      throw new BadRequestException(
        'Schedule must be a valid UTC instant in the next 30 days',
      );
    return schedule;
  }

  private view(row: adminBroadcast, includeTestRecipient = false) {
    return {
      id: row.id,
      environment: row.environment,
      title: row.title,
      body: row.body,
      channel: row.channel,
      audience: row.audience,
      ...(includeTestRecipient && row.audience === 'test'
        ? { testRecipientId: row.testRecipientId }
        : {}),
      status: row.status,
      recipientCount: row.recipientCount,
      pushEligibleCount: row.pushEligibleCount,
      scheduledAt:
        row.scheduledAt?.toISOString() ??
        row.requestedSchedule?.toISOString() ??
        null,
      previewExpiresAt: row.previewExpiresAt.toISOString(),
      confirmedAt: row.confirmedAt?.toISOString() ?? null,
      completedAt: row.completedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      confirmation: `SEND ${row.recipientCount} ${row.environment.toUpperCase()}`,
    };
  }

  async preview(actor: Actor, dto: BroadcastPreviewDto, now = new Date()) {
    const environment = assertBroadcastAccess(
      this.config,
      dto.environment,
      actor,
    );
    const audienceMode = dto.audience ?? 'all';
    const testRecipientId = dto.testRecipientId?.toLowerCase() ?? null;
    assertBroadcastAudience(
      this.config,
      environment,
      audienceMode,
      testRecipientId,
    );
    const title = dto.title.trim(),
      body = dto.body.trim();
    if (!title || !body)
      throw new BadRequestException('Enter a title and message');
    if (dto.channel === 'inboxAndPush' && !broadcastPushEnabled(this.config))
      throw new ForbiddenException(
        'Announcement push is disabled for this environment',
      );
    const requestedSchedule = this.parseSchedule(dto.scheduledAt, now);
    // Idempotent replay of the same preview. No preview is implicitly modified.
    const previous = await this.db.adminBroadcast.findUnique({
      where: { id: dto.requestId },
    });
    if (previous)
      return this.replayPreview(
        previous,
        actor,
        dto,
        title,
        body,
        requestedSchedule,
        now,
      );
    try {
      const row = await this.db.$transaction(
        async (tx) => {
          // Serialize draft creation by admin. A preview cannot generate an
          // unlimited number of large audience snapshots.
          await tx.$queryRaw`SELECT "id" FROM "user" WHERE "id" = ${actor.id} FOR UPDATE`;
          const activeDrafts = await tx.adminBroadcast.count({
            where: {
              createdBy: actor.id,
              environment,
              status: 'draft',
              previewExpiresAt: { gt: now },
            },
          });
          if (activeDrafts >= MAX_ACTIVE_DRAFTS)
            throw new ConflictException(
              'Too many active previews. Cancel an old draft or wait for expiry.',
            );
          const audience = await tx.user.findMany({
            where: {
              ...activeUsers,
              ...(testRecipientId ? { id: testRecipientId } : {}),
            },
            orderBy: { id: 'asc' },
            take: MAX_RECIPIENTS + 1,
            select: {
              id: true,
              notificationPreference: {
                select: { pushEnabled: true, announcementPushEnabled: true },
              },
              pushTokens: {
                where: { enabled: true },
                take: 1,
                select: { id: true },
              },
            },
          });
          if (audienceMode === 'test' && audience.length !== 1)
            throw new ForbiddenException(
              'Approved test account is missing or no longer eligible',
            );
          if (audience.length > MAX_RECIPIENTS)
            throw new BadRequestException(
              `Audience exceeds ${MAX_RECIPIENTS} users; narrow it before sending`,
            );
          const pushAllowed = (user: (typeof audience)[number]) =>
            dto.channel === 'inboxAndPush' &&
            user.notificationPreference?.pushEnabled === true &&
            user.notificationPreference.announcementPushEnabled === true &&
            user.pushTokens.length > 0;
          const pushEligibleCount = audience.filter(pushAllowed).length;
          const created = await tx.adminBroadcast.create({
            data: {
              id: dto.requestId,
              environment,
              createdBy: actor.id,
              title,
              body,
              channel: dto.channel,
              audience: audienceMode,
              testRecipientId,
              requestedSchedule,
              recipientCount: audience.length,
              pushEligibleCount,
              previewExpiresAt: new Date(now.getTime() + PREVIEW_TTL_MS),
            },
          });
          // Snapshot recipient identity without exposing it to the browser. Never
          // send to accounts created/opted-in after the preview was confirmed.
          for (let start = 0; start < audience.length; start += 500) {
            await tx.adminBroadcastRecipient.createMany({
              data: audience.slice(start, start + 500).map((user) => ({
                broadcastId: created.id,
                userId: user.id,
                pushAllowed: pushAllowed(user),
              })),
            });
          }
          return created;
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
          timeout: 20_000,
        },
      );
      return this.view(row, true);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const existing = await this.db.adminBroadcast.findUnique({
          where: { id: dto.requestId },
        });
        if (existing)
          return this.replayPreview(
            existing,
            actor,
            dto,
            title,
            body,
            requestedSchedule,
            now,
          );
      }
      throw error;
    }
  }

  private replayPreview(
    row: adminBroadcast,
    actor: Actor,
    dto: BroadcastPreviewDto,
    title: string,
    body: string,
    schedule: Date | null,
    now: Date,
  ) {
    if (
      row.createdBy !== actor.id ||
      row.environment !== dto.environment ||
      row.title !== title ||
      row.body !== body ||
      row.channel !== dto.channel ||
      row.audience !== (dto.audience ?? 'all') ||
      row.testRecipientId !== (dto.testRecipientId?.toLowerCase() ?? null) ||
      (row.requestedSchedule?.getTime() ?? null) !==
        (schedule?.getTime() ?? null)
    )
      throw new ConflictException(
        'Preview request ID already used; create a new preview',
      );
    if (row.status === 'draft' && row.previewExpiresAt <= now)
      throw new ConflictException(
        'Preview expired; refresh the recipient preview',
      );
    return this.view(row, true);
  }

  async confirm(
    actor: Actor,
    id: string,
    dto: BroadcastConfirmDto,
    context: AuditContext,
    now = new Date(),
  ) {
    const environment = assertBroadcastAccess(
      this.config,
      dto.environment,
      actor,
    );
    return this.db.$transaction(async (tx) => {
      const row = await tx.adminBroadcast.findFirst({
        where: { id, environment, createdBy: actor.id },
      });
      if (!row) throw new NotFoundException('Broadcast preview not found');
      assertBroadcastAudience(
        this.config,
        environment,
        row.audience,
        row.testRecipientId,
      );
      if (
        dto.expectedCount !== row.recipientCount ||
        row.recipientCount < 1 ||
        dto.confirmation !==
          `SEND ${row.recipientCount} ${environment.toUpperCase()}`
      )
        throw new BadRequestException(
          'Confirmation must match the exact preview count and environment',
        );
      // If an HTTP response was lost, retrying the identical request returns
      // the existing campaign, never authorizes a second dispatch.
      if (row.status !== 'draft') {
        if (row.confirmedAt) return this.view(row);
        throw new ConflictException('Preview is no longer available');
      }
      if (
        row.previewExpiresAt <= now ||
        (row.requestedSchedule && row.requestedSchedule <= now)
      )
        throw new ConflictException(
          'Preview or its scheduled time expired; create a new preview',
        );
      if (row.channel === 'inboxAndPush' && !broadcastPushEnabled(this.config))
        throw new ForbiddenException(
          'Announcement push is disabled for this environment',
        );
      const currentCount = await tx.adminBroadcastRecipient.count({
        where: {
          broadcastId: id,
          user: activeUsers,
          ...(row.testRecipientId ? { userId: row.testRecipientId } : {}),
        },
      });
      if (currentCount !== row.recipientCount)
        throw new ConflictException(
          'Recipient eligibility changed; create a new preview',
        );
      const changed = await tx.adminBroadcast.updateMany({
        where: { id, status: 'draft', confirmedAt: null },
        data: {
          status: 'queued',
          confirmedAt: now,
          scheduledAt: row.requestedSchedule ?? now,
        },
      });
      const updated = await tx.adminBroadcast.findUniqueOrThrow({
        where: { id },
      });
      if (changed.count === 1)
        await this.audit(
          tx,
          actor,
          'ADMIN_BROADCAST_CONFIRMED',
          updated,
          context,
        );
      else if (!updated.confirmedAt)
        throw new ConflictException('Preview is no longer available');
      return this.view(updated);
    });
  }

  async cancel(
    actor: Actor,
    id: string,
    environment: string,
    context: AuditContext,
    now = new Date(),
  ) {
    const active = assertBroadcastAccess(this.config, environment, actor);
    return this.db.$transaction(async (tx) => {
      const row = await tx.adminBroadcast.findFirst({
        where: { id, environment: active, createdBy: actor.id },
      });
      if (!row) throw new NotFoundException('Broadcast not found');
      if (row.status === 'cancelled') return this.view(row);
      const changed = await tx.adminBroadcast.updateMany({
        where: { id, status: { in: ['draft', 'queued'] } },
        data: { status: 'cancelled', completedAt: now },
      });
      if (!changed.count)
        throw new ConflictException(
          'Broadcast has started or is already finished',
        );
      await tx.adminBroadcastRecipient.updateMany({
        where: { broadcastId: id, status: 'pending' },
        data: { status: 'skipped' },
      });
      const updated = await tx.adminBroadcast.findUniqueOrThrow({
        where: { id },
      });
      await this.audit(
        tx,
        actor,
        'ADMIN_BROADCAST_CANCELLED',
        updated,
        context,
      );
      return this.view(updated);
    });
  }

  async list(actor: Actor, environment: string) {
    const active = assertBroadcastAccess(this.config, environment, actor);
    const rows = await this.db.adminBroadcast.findMany({
      where: {
        environment: active,
        OR: [
          { status: { not: 'draft' } },
          { createdBy: actor.id, previewExpiresAt: { gt: new Date() } },
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    const groups = await this.db.adminBroadcastRecipient.groupBy({
      by: ['broadcastId', 'status', 'pushStatus'],
      where: { broadcastId: { in: rows.map((r) => r.id) } },
      _count: { _all: true },
    });
    return rows.map((row) => {
      const totals = {
        recorded: 0,
        skipped: 0,
        failed: 0,
        pending: 0,
        pushAccepted: 0,
        pushUncertain: 0,
        removed: row.recipientCount,
      };
      for (const group of groups.filter((g) => g.broadcastId === row.id)) {
        const n = group._count._all;
        totals.removed -= n;
        if (group.status === 'recorded') totals.recorded += n;
        else if (group.status === 'skipped') totals.skipped += n;
        else if (group.status === 'failed') totals.failed += n;
        else totals.pending += n;
        if (group.pushStatus === 'accepted') totals.pushAccepted += n;
        if (group.pushStatus === 'unknown') totals.pushUncertain += n;
      }
      return {
        ...this.view(row),
        canCancel:
          row.createdBy === actor.id &&
          ['draft', 'queued'].includes(row.status),
        totals,
      };
    });
  }

  /** Called only by the environment-local recurring worker. No caller may pass
   * recipients, cross-environment credentials or arbitrary message content. */
  async processDue(now = new Date()): Promise<void> {
    const environment = broadcastEnvironment(this.config);
    if (!environment) return;
    // No abandoned preview can send. Reclaim only never-confirmed drafts.
    await this.db.adminBroadcast.deleteMany({
      where: { environment, status: 'draft', previewExpiresAt: { lt: now } },
    });
    const campaigns = await this.db.adminBroadcast.findMany({
      where: {
        environment,
        status: { in: ['queued', 'running'] },
        scheduledAt: { lte: now },
        OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }],
      },
      orderBy: { scheduledAt: 'asc' },
      take: 3,
    });
    for (const campaign of campaigns) {
      try {
        await this.processCampaign(campaign, environment, now);
      } catch (error) {
        this.logger.warn(
          `Announcement ${campaign.id} batch stopped (${error instanceof Error ? error.name : 'unknown'})`,
        );
      }
    }
  }

  private async processCampaign(
    campaign: adminBroadcast,
    environment: BroadcastEnvironment,
    now: Date,
  ) {
    // One worker owns the campaign batch at a time. An expired lease is
    // reclaimable after restart; recipient-level leases and stable inbox IDs
    // still prevent duplicate delivery if a prior transport outlived its lease.
    const campaignLease = randomUUID();
    const claimed = await this.db.adminBroadcast.updateMany({
      where: {
        id: campaign.id,
        environment,
        status: { in: ['queued', 'running'] },
        OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }],
      },
      data: {
        status: 'running',
        leaseToken: campaignLease,
        leaseExpiresAt: new Date(Date.now() + LEASE_MS),
      },
    });
    if (!claimed.count) return;
    try {
      if (!(await this.campaignAllowed(campaign, environment, now))) {
        await this.expireCampaign(campaign.id, environment, campaignLease, now);
        return;
      }
      // Expired leases can be claimed again; after three attempts, stop instead
      // of retrying indefinitely. Inbox event identity prevents duplicate pushes.
      await this.db.adminBroadcastRecipient.updateMany({
        where: {
          broadcastId: campaign.id,
          status: 'processing',
          leaseExpiresAt: { lte: now },
          attempts: { gte: MAX_ATTEMPTS },
        },
        data: {
          status: 'failed',
          leaseToken: null,
          leaseExpiresAt: null,
          pushStatus: 'unknown',
        },
      });
      const claimable: Prisma.adminBroadcastRecipientWhereInput = {
        broadcastId: campaign.id,
        attempts: { lt: MAX_ATTEMPTS },
        OR: [
          { status: 'pending' },
          { status: 'processing', leaseExpiresAt: { lte: now } },
        ],
      };
      const candidates = await this.db.adminBroadcastRecipient.findMany({
        where: claimable,
        orderBy: { userId: 'asc' },
        take: BATCH_SIZE,
        select: { userId: true },
      });
      for (const recipient of candidates) {
        if (!(await this.campaignAllowed(campaign, environment, new Date()))) {
          await this.expireCampaign(
            campaign.id,
            environment,
            campaignLease,
            new Date(),
          );
          break;
        }
        const active = await this.db.adminBroadcast.findFirst({
          where: {
            id: campaign.id,
            status: 'running',
            environment,
            leaseToken: campaignLease,
          },
          select: { id: true },
        });
        if (!active) break;
        const leaseToken = randomUUID();
        const claim = await this.db.adminBroadcastRecipient.updateMany({
          where: { ...claimable, userId: recipient.userId },
          data: {
            status: 'processing',
            attempts: { increment: 1 },
            leaseToken,
            leaseExpiresAt: new Date(Date.now() + LEASE_MS),
          },
        });
        if (!claim.count) continue;
        await this.deliver(
          campaign,
          recipient.userId,
          leaseToken,
          environment,
          campaignLease,
        );
      }
      const remaining = await this.db.adminBroadcastRecipient.count({
        where: {
          broadcastId: campaign.id,
          status: { in: ['pending', 'processing'] },
        },
      });
      if (!remaining)
        await this.db.adminBroadcast.updateMany({
          where: {
            id: campaign.id,
            environment,
            status: 'running',
            leaseToken: campaignLease,
          },
          data: { status: 'completed', completedAt: new Date() },
        });
    } finally {
      await this.db.adminBroadcast.updateMany({
        where: { id: campaign.id, environment, leaseToken: campaignLease },
        data: { leaseToken: null, leaseExpiresAt: null },
      });
    }
  }

  private async campaignAllowed(
    campaign: adminBroadcast,
    environment: BroadcastEnvironment,
    now: Date,
  ): Promise<boolean> {
    if (
      broadcastEnvironment(this.config) !== environment ||
      !campaign.scheduledAt ||
      !campaign.confirmedAt ||
      now.getTime() - campaign.scheduledAt.getTime() > MAX_LATE_MS ||
      (campaign.channel === 'inboxAndPush' &&
        !broadcastPushEnabled(this.config))
    )
      return false;
    try {
      assertBroadcastAudience(
        this.config,
        environment,
        campaign.audience,
        campaign.testRecipientId,
      );
    } catch {
      return false;
    }
    const creator = await this.db.user.findUnique({
      where: { id: campaign.createdBy },
      select: {
        id: true,
        role: true,
        deletedAt: true,
        deleteScheduledFor: true,
      },
    });
    return Boolean(
      creator &&
      !creator.deletedAt &&
      !creator.deleteScheduledFor &&
      broadcastAdminAllowed(this.config, creator),
    );
  }

  private async expireCampaign(
    id: string,
    environment: BroadcastEnvironment,
    leaseToken: string,
    now: Date,
  ) {
    await this.db.$transaction(async (tx) => {
      const expired = await tx.adminBroadcast.updateMany({
        where: { id, environment, status: 'running', leaseToken },
        data: { status: 'expired', completedAt: now },
      });
      if (!expired.count) return;
      await tx.adminBroadcastRecipient.updateMany({
        where: { broadcastId: id, status: 'pending' },
        data: { status: 'skipped', leaseToken: null, leaseExpiresAt: null },
      });
      // A worker with an expired claim may have recorded a delivery before its
      // receipt was persisted. Never label that uncertainty as a confirmed skip.
      await tx.adminBroadcastRecipient.updateMany({
        where: { broadcastId: id, status: 'processing' },
        data: {
          status: 'failed',
          pushStatus: 'unknown',
          leaseToken: null,
          leaseExpiresAt: null,
        },
      });
    });
  }

  private async deliver(
    campaign: adminBroadcast,
    userId: string,
    leaseToken: string,
    environment: BroadcastEnvironment,
    campaignLease: string,
  ) {
    const where = {
      broadcastId: campaign.id,
      userId,
      status: 'processing',
      leaseToken,
    };
    const row = await this.db.adminBroadcastRecipient.findFirst({
      where,
      select: { attempts: true, pushAllowed: true },
    });
    if (!row) return;
    let status = 'pending';
    let pushStatus: string | null = null;
    try {
      const user = await this.db.user.findFirst({
        where: { ...activeUsers, id: userId },
        select: { id: true },
      });
      const currentCampaign = await this.db.adminBroadcast.findFirst({
        where: {
          id: campaign.id,
          status: 'running',
          environment,
          leaseToken: campaignLease,
        },
        select: { id: true },
      });
      const permitted =
        currentCampaign &&
        (await this.campaignAllowed(campaign, environment, new Date()));
      if (
        !user ||
        !permitted ||
        (campaign.audience === 'test' && userId !== campaign.testRecipientId)
      )
        status = 'skipped';
      else if (campaign.scheduledAt) {
        const result = await this.notifications.notifyAnnouncement(userId, {
          broadcastId: campaign.id,
          title: campaign.title,
          body: campaign.body,
          occurredAt: campaign.scheduledAt,
          push:
            campaign.channel === 'inboxAndPush' &&
            row.pushAllowed &&
            broadcastPushEnabled(this.config),
        });
        if (result.recorded) {
          status = 'recorded';
          pushStatus = result.pushStatus ?? null;
        } else if (result.categoryDisabled) status = 'skipped';
      }
    } catch {
      this.logger.warn(
        `Announcement ${campaign.id} recipient processing interrupted`,
      );
    }
    if (status === 'pending' && row.attempts >= MAX_ATTEMPTS) {
      status = 'failed';
      pushStatus = 'unknown';
    }
    await this.db.adminBroadcastRecipient.updateMany({
      where,
      data: { status, pushStatus, leaseToken: null, leaseExpiresAt: null },
    });
  }
}
