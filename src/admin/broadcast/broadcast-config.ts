import {
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isUUID } from 'class-validator';
import { UserRole } from '../../auth/roles.constants';

export const BROADCAST_ENVIRONMENTS = [
  'local',
  'staging',
  'production',
] as const;
export type BroadcastEnvironment = (typeof BROADCAST_ENVIRONMENTS)[number];

/** Never infer staging from NODE_ENV (the staging container runs production).
 * Explicitly require the deployment's declared Sentry environment as a second
 * check; never accept a request-supplied destination or database connection. */
export function broadcastEnvironment(
  config: ConfigService,
): BroadcastEnvironment | null {
  if (config.get<string>('ADMIN_BROADCASTS_ENABLED') !== 'true') return null;
  const requested = config.get<string>('ADMIN_BROADCAST_ENVIRONMENT');
  const deployment = config.get<string>('SENTRY_ENVIRONMENT')?.toLowerCase();
  const node = config.get<string>('NODE_ENV')?.toLowerCase();
  if (
    requested === 'local' &&
    (node === 'local' || node === 'test') &&
    (!deployment || deployment === 'local')
  )
    return 'local';
  if (requested === 'staging' && deployment === 'staging') return 'staging';
  if (
    requested === 'production' &&
    deployment === 'production' &&
    (node === 'production' || node === 'prod')
  )
    return 'production';
  return null;
}

export function broadcastAdminAllowed(
  config: ConfigService,
  user: { id?: string; role?: string } | null | undefined,
): boolean {
  const ids = (config.get<string>('ADMIN_BROADCAST_ADMIN_IDS') ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  return Boolean(
    user?.id &&
    user.role === UserRole.ADMIN &&
    ids.length &&
    ids.every((id) => isUUID(id)) &&
    ids.includes(user.id),
  );
}

export function assertBroadcastAccess(
  config: ConfigService,
  environment: string,
  user: { id?: string; role?: string },
): BroadcastEnvironment {
  const active = broadcastEnvironment(config);
  if (!active)
    throw new ServiceUnavailableException(
      'Broadcast announcements are disabled or the deployment environment is not configured',
    );
  if (active !== environment)
    throw new ForbiddenException(
      'Broadcast environment does not match this API',
    );
  if (!broadcastAdminAllowed(config, user))
    throw new ForbiddenException(
      'Broadcast admin access is not enabled for this account',
    );
  return active;
}

export function broadcastPushEnabled(config: ConfigService): boolean {
  return config.get<string>('ADMIN_BROADCAST_PUSH_ENABLED') === 'true';
}
