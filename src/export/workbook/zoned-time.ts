/**
 * Profile-timezone helpers for exports. A trading day ends at midnight in
 * the user's profile timezone (SCRUM-13), so date ranges and day buckets are
 * computed there, never in the server's zone.
 */

export function resolveTimeZone(zone: string | null | undefined): string {
  if (!zone) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch {
    return 'UTC';
  }
}

export interface WallClock {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  s: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(zone, f);
  }
  return f;
}

export function wallClock(instant: Date, zone: string): WallClock {
  const parts: Record<string, number> = {};
  for (const p of formatter(zone).formatToParts(instant)) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  return {
    y: parts.year,
    mo: parts.month,
    d: parts.day,
    h: parts.hour % 24,
    mi: parts.minute,
    s: parts.second,
  };
}

/** Offset of `zone` from UTC at `instant`, in milliseconds. */
function offsetMs(instant: Date, zone: string): number {
  const w = wallClock(instant, zone);
  const asUtc = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s);
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/** The UTC instant at which local day `ymd` (YYYY-MM-DD) starts in `zone`. */
export function startOfLocalDay(ymd: string, zone: string): Date {
  const [y, mo, d] = ymd.split('-').map(Number);
  const guess = Date.UTC(y, mo - 1, d);
  let result = guess - offsetMs(new Date(guess), zone);
  // A second pass settles days whose midnight sits next to a DST change.
  result = guess - offsetMs(new Date(result), zone);
  // At a clock change near midnight the estimate can be off by the shift:
  // a skipped midnight (e.g. America/Santiago) lands on the previous day, a
  // repeated one (e.g. Asia/Amman) picks the second midnight. The day starts
  // at the first instant whose local date is `ymd`, so bisect for it to the
  // minute within three hours either side.
  let lo = result - 3 * 3_600_000;
  let hi = result + 3 * 3_600_000;
  if (
    localDate(new Date(lo), zone) < ymd &&
    localDate(new Date(hi), zone) >= ymd
  ) {
    while (hi - lo > 60_000) {
      const mid = lo + Math.floor((hi - lo) / 2 / 60_000) * 60_000;
      if (localDate(new Date(mid), zone) < ymd) lo = mid;
      else hi = mid;
    }
    result = hi;
  }
  return new Date(result);
}

/** Whether `ymd` (YYYY-MM-DD) is a real day, so 2026-02-31 is refused. */
export function isCalendarDate(ymd: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return false;
  const [y, mo, d] = m.slice(1).map(Number);
  const date = new Date(Date.UTC(y, mo - 1, d));
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === mo - 1 &&
    date.getUTCDate() === d
  );
}

export function addDays(ymd: string, days: number): string {
  const [y, mo, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d + days)).toISOString().slice(0, 10);
}

/** Inclusive number of calendar days from `from` to `to`. */
export function daysInclusive(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000) + 1;
}

export function localDate(instant: Date, zone: string): string {
  const w = wallClock(instant, zone);
  return `${w.y}-${String(w.mo).padStart(2, '0')}-${String(w.d).padStart(2, '0')}`;
}

/**
 * The local wall-clock time as a Date whose UTC fields hold it, which is
 * how Excel stores a date cell (it has no time zones).
 */
export function excelLocalDate(
  instant: Date | null | undefined,
  zone: string,
): Date | null {
  if (!instant) return null;
  const w = wallClock(instant, zone);
  return new Date(Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s));
}

/** Today's date (YYYY-MM-DD) in `zone`. */
export function todayIn(zone: string, now = new Date()): string {
  return localDate(now, zone);
}
