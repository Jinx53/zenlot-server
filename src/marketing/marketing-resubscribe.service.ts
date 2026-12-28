import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import {
  marketingConsent,
  marketingResubscribeRequest,
  PrismaClient,
} from '../../prisma/generated/prisma/client';
import { UserRole } from '../auth/roles.constants';
import { BACKGROUND_PRISMA } from '../prisma/background-prisma';
import { EmailService } from '../email/email.service';
import {
  requestUserAllowed,
  resubscribeConfig,
  ResubscribeConfig,
} from './marketing-resubscribe-config';
import {
  MARKETING_TOPICS,
  MarketingResubscribeDto,
  MarketingTopic,
  ResubscribeListDto,
  ResubscribeResolveDto,
} from './marketing-resubscribe.dto';

const COOLDOWN_MS = 24 * 60 * 60 * 1000;
const STALE_ATTEMPT_MS = 10 * 60 * 1000;
const SUPPORT_TIMEOUT_MS = 15_000;
const PAGE_SIZE = 50;
const accountSelect = {
  email: true,
  emailVerified: true,
  deletedAt: true,
  deleteScheduledFor: true,
} as const;
type Account = {
  email: string;
  emailVerified: boolean;
  deletedAt: Date | null;
  deleteScheduledFor: Date | null;
};
type Actor = { id: string; role: string };

const fingerprint = (email: string) =>
  createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
const active = (user: Account | null): user is Account =>
  !!user?.emailVerified && !user.deletedAt && !user.deleteScheduledFor;
function eligible(row: marketingConsent | null): boolean {
  return (
    !!row &&
    !row.needsDeletion &&
    (!!row.createAttemptedAt ||
      row.syncState === 'blocked' ||
      row.syncState === 'action-required')
  );
}
function currentChoice(
  user: Account | null,
  row: marketingConsent | null,
  topic: MarketingTopic,
): boolean {
  return (
    active(user) &&
    !!row &&
    row.emailFingerprint === fingerprint(user.email) &&
    row[topic]
  );
}
function view(row: marketingResubscribeRequest) {
  return {
    id: row.id,
    topic: row.topic,
    status: row.status,
    requestedAt: row.requestedAt.toISOString(),
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
  };
}
function adminView(row: marketingResubscribeRequest) {
  return {
    ...view(row),
    environment: row.environment,
    userId: row.userId,
    notificationState: row.notificationState,
    resolvedBy: row.resolvedBy,
  };
}

@Injectable()
export class MarketingResubscribeService {
  constructor(
    @Inject(BACKGROUND_PRISMA) private readonly db: PrismaClient,
    private readonly config: ConfigService,
    private readonly email: EmailService,
  ) {}

  async get(userId: string) {
    const config = resubscribeConfig(this.config);
    const environment = this.config.get<string>('SENTRY_ENVIRONMENT') ?? '';
    if (!['local', 'staging', 'production'].includes(environment))
      return { resubscribeRequestsEnabled: false, resubscribeRequests: [] };
    const [user, row, requests] = await Promise.all([
      this.db.user.findUnique({ where: { id: userId }, select: accountSelect }),
      this.db.marketingConsent.findUnique({ where: { userId } }),
      Promise.all(
        MARKETING_TOPICS.map((topic) =>
          this.db.marketingResubscribeRequest.findFirst({
            where: { environment, userId, topic },
            orderBy: { requestedAt: 'desc' },
          }),
        ),
      ),
    ]);
    return {
      resubscribeRequestsEnabled:
        requestUserAllowed(config, userId) &&
        active(user) &&
        eligible(row) &&
        MARKETING_TOPICS.some((topic) => !currentChoice(user, row, topic)),
      resubscribeRequests: requests
        .filter((r): r is marketingResubscribeRequest => !!r)
        .map(view),
    };
  }

  async request(userId: string, dto: MarketingResubscribeDto) {
    const config = resubscribeConfig(this.config);
    if (!config || !requestUserAllowed(config, userId))
      throw new ServiceUnavailableException(
        'Marketing review requests are unavailable.',
      );
    return this.db.$transaction(async (tx) => {
      const users = await tx.$queryRaw<Account[]>`
        SELECT "email", "emailVerified", "deletedAt", "deleteScheduledFor"
        FROM "user" WHERE "id" = ${userId} FOR UPDATE
      `;
      const user = users[0] ?? null;
      if (!active(user))
        throw new BadRequestException('Verify your current email first.');
      await tx.$queryRaw`SELECT "userId" FROM "marketingConsent" WHERE "userId" = ${userId} FOR UPDATE`;
      const row = await tx.marketingConsent.findUnique({ where: { userId } });
      if (!eligible(row) || currentChoice(user, row, dto.topic))
        throw new ConflictException(
          'Marketing review is not needed for this topic.',
        );
      const matches = await tx.user.count({
        where: { email: { equals: user.email, mode: 'insensitive' } },
      });
      if (matches !== 1)
        throw new ConflictException(
          'Marketing review is unavailable for this email.',
        );
      const latest = await tx.marketingResubscribeRequest.findFirst({
        where: { userId, environment: config.environment, topic: dto.topic },
        orderBy: { requestedAt: 'desc' },
      });
      // Same pending identity is an idempotent retry, regardless of revision.
      if (
        latest?.status === 'pending' &&
        latest.emailFingerprint === fingerprint(user.email)
      )
        return view(latest);
      if (dto.revision !== (row?.revision ?? 0))
        throw new ConflictException('Marketing preferences changed. Reload.');
      if (latest && Date.now() - latest.requestedAt.getTime() < COOLDOWN_MS)
        throw new HttpException(
          'A recent review request already exists for this topic.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      const request = await tx.marketingResubscribeRequest.create({
        data: {
          environment: config.environment,
          userId,
          emailFingerprint: fingerprint(user.email),
          topic: dto.topic,
        },
      });
      await tx.auditLog.create({
        data: {
          userId,
          action: 'MARKETING_RESUBSCRIBE_REQUESTED',
          resource: 'marketingResubscribeRequest',
          resourceId: request.id,
          changes: {
            topic: request.topic,
            environment: config.environment,
            status: 'pending',
          },
        },
      });
      return view(request);
    });
  }

  private async assertAdmin(
    actor: Actor,
    environment: string,
  ): Promise<ResubscribeConfig> {
    const config = resubscribeConfig(this.config);
    if (!config)
      throw new ServiceUnavailableException('Marketing review is unavailable.');
    if (
      environment !== config.environment ||
      actor.role !== String(UserRole.ADMIN) ||
      !config.adminIds.includes(actor.id)
    )
      throw new ForbiddenException(
        'Marketing review admin access is not enabled.',
      );
    const user = await this.db.user.findUnique({
      where: { id: actor.id },
      select: { role: true, deletedAt: true, deleteScheduledFor: true },
    });
    if (
      !user ||
      user.role !== String(UserRole.ADMIN) ||
      user.deletedAt ||
      user.deleteScheduledFor
    )
      throw new ForbiddenException(
        'Marketing review admin access is not enabled.',
      );
    return config;
  }

  async list(actor: Actor, dto: ResubscribeListDto) {
    const config = await this.assertAdmin(actor, dto.environment);
    const filter = {
      environment: config.environment,
      ...(config.testSink ? { userId: { in: config.testUserIds } } : {}),
      status: dto.status ?? 'pending',
    };
    if (
      dto.cursor &&
      !(await this.db.marketingResubscribeRequest.findFirst({
        where: { ...filter, id: dto.cursor },
        select: { id: true },
      }))
    )
      throw new BadRequestException('Invalid review cursor.');
    const rows = await this.db.marketingResubscribeRequest.findMany({
      where: filter,
      orderBy: [{ requestedAt: 'asc' }, { id: 'asc' }],
      ...(dto.cursor ? { cursor: { id: dto.cursor }, skip: 1 } : {}),
      take: PAGE_SIZE + 1,
    });
    const items = rows.slice(0, PAGE_SIZE);
    return {
      environment: config.environment,
      requests: items.map(adminView),
      nextCursor: rows.length > PAGE_SIZE ? (items.at(-1)?.id ?? null) : null,
    };
  }

  async resolve(actor: Actor, id: string, dto: ResubscribeResolveDto) {
    const config = await this.assertAdmin(actor, dto.environment);
    return this.db.$transaction(async (tx) => {
      const admins = await tx.$queryRaw<
        {
          role: string;
          deletedAt: Date | null;
          deleteScheduledFor: Date | null;
        }[]
      >`SELECT "role","deletedAt","deleteScheduledFor" FROM "user" WHERE "id" = ${actor.id} FOR UPDATE`;
      const admin = admins[0];
      if (
        !admin ||
        admin.role !== String(UserRole.ADMIN) ||
        admin.deletedAt ||
        admin.deleteScheduledFor
      )
        throw new ForbiddenException(
          'Marketing review admin access is not enabled.',
        );
      const row = await tx.marketingResubscribeRequest.findFirst({
        where: {
          id,
          environment: config.environment,
          ...(config.testSink ? { userId: { in: config.testUserIds } } : {}),
        },
      });
      if (!row)
        throw new NotFoundException('Marketing review request not found.');
      if (row.status === dto.status) return adminView(row);
      if (row.status !== 'pending')
        throw new ConflictException(
          'This review request has already been closed.',
        );
      const updated = await tx.marketingResubscribeRequest.updateMany({
        where: { id, environment: config.environment, status: 'pending' },
        data: {
          status: dto.status,
          resolvedAt: new Date(),
          resolvedBy: actor.id,
          emailFingerprint: null,
        },
      });
      if (updated.count !== 1)
        throw new ConflictException('This review request has changed.');
      await tx.marketingResubscribeRequest.updateMany({
        where: { id, notificationState: 'pending' },
        data: { notificationState: 'cancelled' },
      });
      await tx.auditLog.create({
        data: {
          userId: actor.id,
          action: 'MARKETING_RESUBSCRIBE_REVIEWED',
          resource: 'marketingResubscribeRequest',
          resourceId: id,
          changes: {
            environment: config.environment,
            status: dto.status,
            topic: row.topic,
          },
        },
      });
      return adminView(
        await tx.marketingResubscribeRequest.findUniqueOrThrow({
          where: { id },
        }),
      );
    });
  }

  /** Durable at-most-once support email attempt. SMTP offers no reliable
   * idempotency token, so an ambiguous result must not generate a second alert.
   * The admin review request remains pending even if email delivery is unknown.
   */
  async processDue() {
    const config = resubscribeConfig(this.config);
    if (!config) return;
    await this.db.marketingResubscribeRequest.updateMany({
      where: {
        environment: config.environment,
        ...(config.testSink ? { userId: { in: config.testUserIds } } : {}),
        notificationState: 'sending',
        notificationAttemptedAt: {
          lt: new Date(Date.now() - STALE_ATTEMPT_MS),
        },
      },
      data: {
        notificationState: 'unknown',
        notificationCompletedAt: new Date(),
      },
    });
    const items = await this.db.marketingResubscribeRequest.findMany({
      where: {
        environment: config.environment,
        ...(config.testSink ? { userId: { in: config.testUserIds } } : {}),
        status: 'pending',
        notificationState: 'pending',
      },
      orderBy: { requestedAt: 'asc' },
      take: 5,
    });
    for (const row of items) {
      const topic = MARKETING_TOPICS.find((topic) => topic === row.topic);
      const [user, consent] = row.userId
        ? await Promise.all([
            this.db.user.findUnique({
              where: { id: row.userId },
              select: accountSelect,
            }),
            this.db.marketingConsent.findUnique({
              where: { userId: row.userId },
            }),
          ])
        : [null, null];
      if (
        !row.userId ||
        !topic ||
        !requestUserAllowed(config, row.userId) ||
        !active(user) ||
        row.emailFingerprint !== fingerprint(user.email) ||
        !eligible(consent) ||
        currentChoice(user, consent, topic)
      ) {
        await this.db.marketingResubscribeRequest.updateMany({
          where: {
            id: row.id,
            status: 'pending',
            notificationState: 'pending',
          },
          data: {
            status: 'cancelled',
            resolvedAt: new Date(),
            emailFingerprint: null,
            notificationState: 'cancelled',
          },
        });
        continue;
      }
      const claim = await this.db.marketingResubscribeRequest.updateMany({
        where: {
          id: row.id,
          status: 'pending',
          notificationState: 'pending',
          notificationAttemptedAt: null,
        },
        data: {
          notificationState: 'sending',
          notificationAttemptedAt: new Date(),
        },
      });
      if (claim.count !== 1) continue;
      const current = await this.db.marketingResubscribeRequest.findUnique({
        where: { id: row.id },
        select: { status: true },
      });
      const currentConfig = resubscribeConfig(this.config);
      if (
        current?.status !== 'pending' ||
        currentConfig?.environment !== config.environment ||
        currentConfig.recipient !== config.recipient
      ) {
        await this.db.marketingResubscribeRequest.updateMany({
          where: { id: row.id, notificationState: 'sending' },
          data: {
            notificationState: 'cancelled',
            notificationCompletedAt: new Date(),
          },
        });
        continue;
      }
      const sent = await this.sendOnce(config, row.id, row.userId, topic);
      await this.db.marketingResubscribeRequest.updateMany({
        where: { id: row.id, notificationState: 'sending' },
        data: {
          notificationState: sent ? 'sent' : 'unknown',
          notificationCompletedAt: new Date(),
        },
      });
    }
  }

  private async sendOnce(
    config: ResubscribeConfig,
    id: string,
    userId: string,
    topic: MarketingTopic,
  ) {
    let timer: NodeJS.Timeout | undefined;
    try {
      // The transport may complete after timeout. Never retry a potentially
      // accepted email. The queue remains the source of truth for support.
      return await Promise.race([
        this.email.sendMarketingResubscribeRequest(
          config.recipient,
          id,
          userId,
          topic,
          config.environment,
          config.testSink === true,
        ),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), SUPPORT_TIMEOUT_MS);
        }),
      ]);
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
