import { Prisma } from '../../prisma/generated/prisma/client';

/**
 * What an operator did to someone else. These rows hold no personal data of
 * the operator in `changes`, and stay accountable after the operator leaves.
 */
export const OPERATOR_AUDIT_ACTIONS = [
  'ACCOUNT_RECOVERY_OPENED',
  'ADMIN_USER_HARD_DELETED',
  'MARKETING_RESUBSCRIBE_REVIEWED',
];
export const OPERATOR_AUDIT_RESOURCES = ['adminBroadcast'];

/**
 * Removes the personal data that deleting the `user` row leaves behind:
 * `feedback.userId` has no foreign key, and `auditLog` rows survive with
 * `userId = NULL`.
 *
 * Call it inside the deletion transaction and BEFORE the user row is deleted,
 * because afterwards the audit rows can no longer be found by `userId`.
 * Audit rows keep their action, time and internal IDs, so the security history
 * remains without the IP address, device or profile values.
 */
export async function eraseAccountTraces(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<{ feedback: number }> {
  const feedback = await tx.feedback.deleteMany({ where: { userId } });
  await tx.auditLog.updateMany({
    where: { userId },
    data: { ipAddress: null, userAgent: null },
  });
  await tx.auditLog.updateMany({
    where: {
      userId,
      action: { notIn: OPERATOR_AUDIT_ACTIONS },
      resource: { notIn: OPERATOR_AUDIT_RESOURCES },
    },
    data: { changes: Prisma.DbNull },
  });
  return { feedback: feedback.count };
}
