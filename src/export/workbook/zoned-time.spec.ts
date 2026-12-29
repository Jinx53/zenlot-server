import {
  addDays,
  daysInclusive,
  excelLocalDate,
  localDate,
  resolveTimeZone,
  startOfLocalDay,
} from './zoned-time';

describe('export zoned time', () => {
  it('starts a local day at midnight in the profile zone', () => {
    expect(startOfLocalDay('2026-07-01', 'America/Toronto').toISOString()).toBe(
      '2026-07-01T04:00:00.000Z',
    );
    expect(startOfLocalDay('2026-12-01', 'America/Toronto').toISOString()).toBe(
      '2026-12-01T05:00:00.000Z',
    );
    expect(startOfLocalDay('2026-03-08', 'America/Toronto').toISOString()).toBe(
      '2026-03-08T05:00:00.000Z',
    );
    expect(startOfLocalDay('2026-12-01', 'Asia/Kolkata').toISOString()).toBe(
      '2026-11-30T18:30:00.000Z',
    );
    expect(startOfLocalDay('2026-12-01', 'UTC').toISOString()).toBe(
      '2026-12-01T00:00:00.000Z',
    );
  });

  it('buckets an instant into its local date', () => {
    const lateEvening = new Date('2026-12-02T03:30:00Z');
    expect(localDate(lateEvening, 'America/Toronto')).toBe('2026-12-01');
    expect(localDate(lateEvening, 'UTC')).toBe('2026-12-02');
  });

  it('writes local wall-clock time for Excel', () => {
    expect(
      excelLocalDate(
        new Date('2026-12-02T03:30:00Z'),
        'America/Toronto',
      )?.toISOString(),
    ).toBe('2026-12-01T22:30:00.000Z');
    expect(excelLocalDate(null, 'UTC')).toBeNull();
  });

  it('counts and steps calendar days', () => {
    expect(daysInclusive('2026-01-01', '2026-01-01')).toBe(1);
    expect(daysInclusive('2026-01-01', '2026-12-31')).toBe(365);
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('falls back to UTC for a bad zone', () => {
    expect(resolveTimeZone('Not/AZone')).toBe('UTC');
    expect(resolveTimeZone(null)).toBe('UTC');
    expect(resolveTimeZone('Europe/Paris')).toBe('Europe/Paris');
  });
});
