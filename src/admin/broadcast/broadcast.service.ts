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
  broadcastAdminAllowed,
  broadcastEnvironment,
  BroadcastEnvironment,
  broadcastPushEnabled,
} from './broadcast-config';
import { BroadcastConfirmDto, BroadcastPreviewDto } from './broadcast.dto';

const MAX_RECIPIENTS = 5000;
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

  private view(row: adminBroadcast) {
    return {
      id: row.id,
      environment: row.environment,
      title: row.title,
      body: row.body,
      channel: row.channel,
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
          const audience = await tx.user.findMany({
            where: activeUsers,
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
              data: audience
                .slice(start, start + 500)
                .map((user) => ({
                  broadcastId: created.id,
                  userId: user.id,
                  pushAllowed: pushAllowed(user),
                })),
            });
          }
          return created;
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
          timeout: 20_000,
        },
      );
      return this.view(row);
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
    return this.view(row);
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
        where: { broadcastId: id, user: activeUsers },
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
    // Revoked server permission or an excessively late send never broadens
    // authority. Pending recipients are abandoned; already-recorded stay intact.
    const creator = await this.db.user.findUnique({
      where: { id: campaign.createdBy },
      select: {
        id: true,
        role: true,
        deletedAt: true,
        deleteScheduledFor: true,
      },
    });
    if (
      !campaign.scheduledAt ||
      !campaign.confirmedAt ||
      now.getTime() - campaign.scheduledAt.getTime() > MAX_LATE_MS ||
      !creator ||
      creator.deletedAt ||
      creator.deleteScheduledFor ||
      !broadcastAdminAllowed(this.config, creator) ||
      (campaign.channel === 'inboxAndPush' &&
        !broadcastPushEnabled(this.config))
    ) {
      await this.db.$transaction(async (tx) => {
        await tx.adminBroadcast.updateMany({
          where: {
            id: campaign.id,
            environment,
            status: { in: ['queued', 'running'] },
          },
          data: { status: 'expired', completedAt: now },
        });
        await tx.adminBroadcastRecipient.updateMany({
          where: {
            broadcastId: campaign.id,
            status: { in: ['pending', 'processing'] },
          },
          data: { status: 'skipped', leaseToken: null, leaseExpiresAt: null },
        });
      });
      return;
    }
    if (campaign.status === 'queued') {
      const started = await this.db.adminBroadcast.updateMany({
        where: { id: campaign.id, environment, status: 'queued' },
        data: { status: 'running' },
      });
      if (!started.count) return;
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
      if (broadcastEnvironment(this.config) !== environment) break;
      const active = await this.db.adminBroadcast.findFirst({
        where: { id: campaign.id, status: 'running', environment },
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
      await this.deliver(campaign, recipient.userId, leaseToken);
    }
    const remaining = await this.db.adminBroadcastRecipient.count({
      where: {
        broadcastId: campaign.id,
        status: { in: ['pending', 'processing'] },
      },
    });
    if (!remaining)
      await this.db.adminBroadcast.updateMany({
        where: { id: campaign.id, environment, status: 'running' },
        data: { status: 'completed', completedAt: new Date() },
      });
  }

  private async deliver(
    campaign: adminBroadcast,
    userId: string,
    leaseToken: string,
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
      if (!user) status = 'skipped';
      else {
        const result = await this.notifications.notifyAnnouncement(userId, {
          broadcastId: campaign.id,
          title: campaign.title,
          body: campaign.body,
          occurredAt: campaign.scheduledAt!,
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
