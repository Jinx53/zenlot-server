import { ConfigService } from '@nestjs/config';

/** `dry-run` only counts. Deletion has to be switched on with `delete`. */
export type AuditRetentionMode = 'off' | 'dry-run' | 'delete';

export interface AuditRetentionConfig {
  mode: AuditRetentionMode;
  /** How long most records are kept, in calendar months. */
  months: number;
  /** How long routine session refreshes are kept, in days. */
  refreshDays: number;
}

const MODES: readonly string[] = ['off', 'dry-run', 'delete'];

/**
 * Bounds stop a typing mistake from deleting recent records (too low) or
 * quietly keeping them for years (too high).
 */
const MONTHS = { fallback: 12, min: 6, max: 36 };
const REFRESH_DAYS = { fallback: 90, min: 30, max: 365 };

/**
 * Throws on any value it doesn't understand, so a bad setting stops the run
 * and raises an alert instead of deleting with a guessed period.
 */
export function auditRetentionConfig(
  config: ConfigService,
): AuditRetentionConfig {
  const mode = read(config, 'AUDIT_RETENTION_MODE') ?? 'dry-run';
  if (!MODES.includes(mode)) {
    throw new Error(`AUDIT_RETENTION_MODE must be one of ${MODES.join(', ')}`);
  }
  return {
    mode: mode as AuditRetentionMode,
    months: period(config, 'AUDIT_RETENTION_MONTHS', MONTHS),
    refreshDays: period(config, 'AUDIT_RETENTION_REFRESH_DAYS', REFRESH_DAYS),
  };
}

function read(config: ConfigService, key: string): string | undefined {
  return config.get<string>(key)?.trim() || undefined;
}

function period(
  config: ConfigService,
  key: string,
  { fallback, min, max }: { fallback: number; min: number; max: number },
): number {
  const raw = read(config, key);
  if (raw === undefined) return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!(value >= min && value <= max)) {
    throw new Error(`${key} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

/**
 * The same UTC time `months` earlier. A day the target month doesn't have
 * becomes its last day (29 February to 28 February), never a later date that
 * would delete records early.
 */
export function monthsBefore(now: Date, months: number): Date {
  const cutoff = new Date(now);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - months);
  if (cutoff.getUTCDate() !== now.getUTCDate()) cutoff.setUTCDate(0);
  return cutoff;
}

export function daysBefore(now: Date, days: number): Date {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}
