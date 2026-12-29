import {
  addDays,
  daysInclusive,
  isCalendarDate,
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

  it('starts a day whose midnight is skipped at its first real minute', () => {
    // Chile moves clocks from 00:00 to 01:00 on Sep 6, 2026.
    expect(
      startOfLocalDay('2026-09-06', 'America/Santiago').toISOString(),
    ).toBe('2026-09-06T04:00:00.000Z');
    expect(
      localDate(
        startOfLocalDay('2026-09-06', 'America/Santiago'),
        'America/Santiago',
      ),
    ).toBe('2026-09-06');
    expect(
      startOfLocalDay('2026-09-05', 'America/Santiago').toISOString(),
    ).toBe('2026-09-05T04:00:00.000Z');
    // Clocks go back from 00:00 to 23:00 on Apr 5, so the last hour of Apr 4
    // repeats and Apr 5 begins at the later midnight.
    expect(
      startOfLocalDay('2026-04-05', 'America/Santiago').toISOString(),
    ).toBe('2026-04-05T04:00:00.000Z');
    expect(
      localDate(new Date('2026-04-05T03:59:00Z'), 'America/Santiago'),
    ).toBe('2026-04-04');
  });

  it('starts a day whose midnight repeats at the first midnight', () => {
    // Jordan moved clocks back from 01:00 to 00:00 on Oct 29, 2021.
    expect(startOfLocalDay('2021-10-29', 'Asia/Amman').toISOString()).toBe(
      '2021-10-28T21:00:00.000Z',
    );
    expect(localDate(new Date('2021-10-28T20:59:00Z'), 'Asia/Amman')).toBe(
      '2021-10-28',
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

  it('accepts only real calendar days', () => {
    expect(isCalendarDate('2026-02-28')).toBe(true);
    expect(isCalendarDate('2028-02-29')).toBe(true);
    expect(isCalendarDate('2026-02-29')).toBe(false);
    expect(isCalendarDate('2026-02-31')).toBe(false);
    expect(isCalendarDate('2026-13-01')).toBe(false);
    expect(isCalendarDate('26-1-1')).toBe(false);
  });

  it('falls back to UTC for a bad zone', () => {
    expect(resolveTimeZone('Not/AZone')).toBe('UTC');
    expect(resolveTimeZone(null)).toBe('UTC');
    expect(resolveTimeZone('Europe/Paris')).toBe('Europe/Paris');
  });

  it('starts every day at the first minute of that local date', () => {
    const zones = [
      'America/Toronto',
      'America/Santiago',
      'America/Havana',
      'Asia/Amman',
      'Asia/Beirut',
      'Europe/London',
      'Australia/Lord_Howe',
      'Pacific/Chatham',
      'Asia/Kolkata',
    ];
    for (const zone of zones) {
      for (let day = '2021-01-01'; day <= '2027-12-31'; day = addDays(day, 1)) {
        const start = startOfLocalDay(day, zone);
        expect([zone, day, localDate(start, zone)]).toEqual([zone, day, day]);
        const before = localDate(new Date(start.getTime() - 60_000), zone);
        expect([zone, day, before < day]).toEqual([zone, day, true]);
      }
    }
  });
});
