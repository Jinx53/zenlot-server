import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as Sentry from '@sentry/nestjs';
import type {
  analyticsDeletion,
  PrismaClient,
} from '../../../prisma/generated/prisma/client';
import { BACKGROUND_PRISMA } from '../../prisma/background-prisma';
import {
  MixpanelDeletionClient,
  MixpanelDeletionError,
  MixpanelProjectAccess,
} from './mixpanel-deletion.client';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** Mixpanel can take several weeks, so its progress is only worth a daily look. */
const STATUS_CHECK_INTERVAL_MS = DAY_MS;
export const OVERDUE_AFTER_MS = 45 * DAY_MS;
/** Mixpanel allows one request a second. */
const REQUEST_SPACING_MS = 1_100;
const BATCH = 100;

/** Mixpanel ended these without deleting, so the request has to be sent again. */
const ENDED_WITHOUT_DELETING = new Set(['FAILURE', 'REVOKED', 'NOT_FOUND']);

@Injectable()
export class AnalyticsDeletionService {
  private readonly logger = new Logger(AnalyticsDeletionService.name);

  constructor(
    @Inject(BACKGROUND_PRISMA) private readonly prisma: PrismaClient,
    private readonly config: ConfigService,
    private readonly mixpanel: MixpanelDeletionClient,
  ) {}

  get isConfigured(): boolean {
    return !!this.value('MIXPANEL_DELETION_TOKEN') && !!this.appToken;
  }

  /** Sends due requests, follows up on sent ones, and reports overdue ones. */
  async run(): Promise<void> {
    if (this.isConfigured) await this.processDue();
    // Without the tokens the requests only wait, which must not go unnoticed.
    await this.reportOverdue();
  }

  private async processDue(): Promise<void> {
    const due = await this.prisma.analyticsDeletion.findMany({
      where: {
        status: { in: ['PENDING', 'SUBMITTED'] },
        nextAttemptAt: { lte: new Date() },
      },
      orderBy: { nextAttemptAt: 'asc' },
      take: BATCH,
    });
    let isFirstRequest = true;
    for (const task of due) {
      const access = this.accessFor(task.project);
      if (!access) {
        await this.finish(task);
        continue;
      }
      if (!(await this.claim(task))) continue;
      if (!isFirstRequest) await this.pause();
      isFirstRequest = false;
      try {
        if (task.status === 'SUBMITTED') await this.followUp(task, access);
        else await this.submit(task, access);
      } catch (error) {
        // The claim has already set when this task is tried again.
        if (!(error instanceof MixpanelDeletionError)) throw error;
        this.logger.warn(`${error.message}, task ${task.id}`);
        if (error.isAccessRejected) {
          Sentry.captureMessage('Mixpanel rejected the data deletion token', {
            level: 'error',
            extra: { status: error.status, project: task.project },
          });
          return;
        }
        if (error.isRateLimited) return;
      }
    }
  }

  /**
   * Reserves the task by moving its next attempt, so a second worker skips it
   * and a crash or a failed request is retried at that time.
   */
  private async claim(task: analyticsDeletion): Promise<boolean> {
    const wait =
      task.status === 'SUBMITTED'
        ? STATUS_CHECK_INTERVAL_MS
        : Math.min(DAY_MS, HOUR_MS * 2 ** Math.min(task.attempts, 5));
    const { count } = await this.prisma.analyticsDeletion.updateMany({
      where: {
        id: task.id,
        status: task.status,
        nextAttemptAt: task.nextAttemptAt,
      },
      data: {
        nextAttemptAt: new Date(Date.now() + wait),
        ...(task.status === 'PENDING' ? { attempts: { increment: 1 } } : {}),
      },
    });
    return count === 1;
  }

  private async submit(
    task: analyticsDeletion,
    access: MixpanelProjectAccess,
  ): Promise<void> {
    const trackingId = await this.mixpanel.create(access, task.userId!);
    const now = new Date();
    await this.prisma.analyticsDeletion.update({
      where: { id: task.id },
      data: {
        status: 'SUBMITTED',
        trackingId,
        attempts: 0,
        submittedAt: now,
        nextAttemptAt: new Date(now.getTime() + STATUS_CHECK_INTERVAL_MS),
      },
    });
  }

  private async followUp(
    task: analyticsDeletion,
    access: MixpanelProjectAccess,
  ): Promise<void> {
    const status = await this.mixpanel.status(access, task.trackingId!);
    if (status === 'SUCCESS') return this.finish(task);
    if (!ENDED_WITHOUT_DELETING.has(status)) return;
    this.logger.warn(`Mixpanel deletion ended as ${status}, task ${task.id}`);
    await this.prisma.analyticsDeletion.update({
      where: { id: task.id },
      data: { status: 'PENDING', trackingId: null, nextAttemptAt: new Date() },
    });
  }

  private async finish(task: analyticsDeletion): Promise<void> {
    await this.prisma.analyticsDeletion.update({
      where: { id: task.id },
      data: {
        status: 'DONE',
        completedAt: new Date(),
        userId: null,
        // Mixpanel answers a task ID with the account ID.
        trackingId: null,
      },
    });
  }

  private async reportOverdue(): Promise<void> {
    const now = Date.now();
    const { count } = await this.prisma.analyticsDeletion.updateMany({
      where: {
        status: { not: 'DONE' },
        alertedAt: null,
        createdAt: { lte: new Date(now - OVERDUE_AFTER_MS) },
      },
      data: { alertedAt: new Date(now) },
    });
    if (!count) return;
    const message = 'Mixpanel data deletion unfinished after 45 days';
    this.logger.error(`${message}: ${count} request(s)`);
    Sentry.captureMessage(message, {
      level: 'error',
      extra: { count, isConfigured: this.isConfigured },
    });
  }

  /**
   * Null when the server has no Mixpanel project of its own: it sends nothing,
   * or it shares the app's project, which the app's request covers.
   */
  private accessFor(project: string): MixpanelProjectAccess | null {
    const serverToken = this.value('MIXPANEL_TOKEN');
    const projectToken = project === 'app' ? this.appToken : serverToken;
    if (!projectToken) return null;
    if (project !== 'app' && projectToken === this.appToken) return null;
    return {
      projectToken,
      deletionToken: this.value('MIXPANEL_DELETION_TOKEN')!,
    };
  }

  private get appToken() {
    return this.value('MIXPANEL_APP_TOKEN');
  }

  private value(name: string): string | undefined {
    return this.config.get<string>(name)?.trim() || undefined;
  }

  /** Overridden in tests. */
  protected pause(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, REQUEST_SPACING_MS));
  }
}
