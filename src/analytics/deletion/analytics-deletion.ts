import { Prisma } from '../../../prisma/generated/prisma/client';

/**
 * The Mixpanel projects that hold account data: the app and the server each
 * send to their own.
 */
export const ANALYTICS_PROJECTS = ['app', 'server'] as const;
export type AnalyticsProject = (typeof ANALYTICS_PROJECTS)[number];

/**
 * Events sent just before the deletion can still be on their way, and Mixpanel
 * only deletes what it already has.
 */
export const FIRST_ATTEMPT_DELAY_MS = 60 * 60_000;

/**
 * Records that the account's Mixpanel data must be deleted. Call it inside the
 * transaction that deletes the user row, so that neither can happen without the
 * other. It contacts nobody: AnalyticsDeletionService sends the request later.
 */
export async function recordAnalyticsDeletion(
  tx: Prisma.TransactionClient,
  userId: string,
  now = new Date(),
): Promise<void> {
  const nextAttemptAt = new Date(now.getTime() + FIRST_ATTEMPT_DELAY_MS);
  await tx.analyticsDeletion.createMany({
    data: ANALYTICS_PROJECTS.map((project) => ({
      userId,
      project,
      nextAttemptAt,
    })),
    skipDuplicates: true,
  });
}
