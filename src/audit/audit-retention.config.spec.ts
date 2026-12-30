import { ConfigService } from '@nestjs/config';
import { auditRetentionConfig, monthsBefore } from './audit-retention.config';

const read = (env: Record<string, string> = {}) =>
  auditRetentionConfig(new ConfigService(env));

describe('auditRetentionConfig', () => {
  it('defaults to a dry run with the agreed periods', () => {
    const defaults = { mode: 'dry-run', months: 12, refreshDays: 90 };
    expect(read()).toEqual(defaults);
    expect(
      read({ AUDIT_RETENTION_MODE: ' ', AUDIT_RETENTION_MONTHS: '' }),
    ).toEqual(defaults);
  });

  it('accepts values at the limits', () => {
    expect(
      read({
        AUDIT_RETENTION_MODE: 'delete',
        AUDIT_RETENTION_MONTHS: '6',
        AUDIT_RETENTION_REFRESH_DAYS: '30',
      }),
    ).toEqual({ mode: 'delete', months: 6, refreshDays: 30 });
  });

  it.each([
    ['AUDIT_RETENTION_MODE', 'Delete'],
    ['AUDIT_RETENTION_MONTHS', '0'],
    ['AUDIT_RETENTION_MONTHS', '5'],
    ['AUDIT_RETENTION_MONTHS', '37'],
    ['AUDIT_RETENTION_MONTHS', '-12'],
    ['AUDIT_RETENTION_MONTHS', '12.5'],
    ['AUDIT_RETENTION_MONTHS', '12 months'],
    ['AUDIT_RETENTION_REFRESH_DAYS', '29'],
    ['AUDIT_RETENTION_REFRESH_DAYS', '366'],
  ])('rejects %s=%s', (key, value) => {
    expect(() => read({ [key]: value })).toThrow(key);
  });
});

describe('monthsBefore', () => {
  it.each([
    ['2027-12-30T03:45:00.000Z', '2026-12-30T03:45:00.000Z'],
    // No 29 February in 2027: the earlier day keeps records longer, not less.
    ['2028-02-29T03:45:00.000Z', '2027-02-28T03:45:00.000Z'],
  ])('puts 12 months before %s at %s', (now, expected) => {
    expect(monthsBefore(new Date(now), 12).toISOString()).toBe(expected);
  });
});
