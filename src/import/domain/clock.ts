/**
 * Broker wall-clock → UTC conversion (PRD §8 step 3, TRD §7). MT4 reports
 * carry no zone, so the trader confirms a rule: a fixed UTC offset, or an
 * IANA zone whose rules (DST included) are applied per timestamp. A local
 * time that is repeated or skipped at a clock change is never guessed.
 */
export type ClockRule =
  | { kind: 'fixed'; offsetMinutes: number }
  | { kind: 'iana'; zone: string };

export type ClockResult =
  | { ok: true; utc: Date }
  | {
      ok: false;
      reasonCode:
        | 'ambiguous_local_time'
        | 'nonexistent_local_time'
        | 'invalid_time';
    };

export function isValidClockRule(rule: unknown): rule is ClockRule {
  if (!rule || typeof rule !== 'object') return false;
  const r = rule as Record<string, unknown>;
  if (r.kind === 'fixed') {
    return (
      Number.isInteger(r.offsetMinutes) &&
      Math.abs(r.offsetMinutes as number) <= 14 * 60
    );
  }
  if (r.kind === 'iana' && typeof r.zone === 'string') {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: r.zone });
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

interface WallClock {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  s: number;
}

/** "YYYY.MM.DD HH:MM[:SS]" → components, validated as a real calendar time. */
export function parseBrokerTime(raw: string): WallClock | null {
  const m = /^(\d{4})\.(\d{2})\.(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/.exec(
    raw,
  );
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map((v) => Number(v ?? 0));
  const probe = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  if (
    probe.getUTCFullYear() !== y ||
    probe.getUTCMonth() !== mo - 1 ||
    probe.getUTCDate() !== d ||
    h > 23 ||
    mi > 59 ||
    s > 59
  ) {
    return null;
  }
  return { y, mo, d, h, mi, s };
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function zoneParts(zone: string, at: number): WallClock {
  let fmt = formatters.get(zone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(zone, fmt);
  }
  const parts = Object.fromEntries(
    fmt.formatToParts(new Date(at)).map((p) => [p.type, p.value]),
  );
  return {
    y: Number(parts.year),
    mo: Number(parts.month),
    d: Number(parts.day),
    h: Number(parts.hour),
    mi: Number(parts.minute),
    s: Number(parts.second),
  };
}

const asUtcMillis = (w: WallClock): number =>
  Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s);

export function toUtc(raw: string, rule: ClockRule): ClockResult {
  const wall = parseBrokerTime(raw);
  if (!wall) return { ok: false, reasonCode: 'invalid_time' };
  const naive = asUtcMillis(wall);
  if (rule.kind === 'fixed') {
    return { ok: true, utc: new Date(naive - rule.offsetMinutes * 60_000) };
  }
  // Every instant whose local wall clock equals the reported time. Offsets in
  // use never exceed ±14h and change at most once around a given time, so
  // testing the offsets in force 26h either side finds every candidate.
  const offsets = new Set<number>();
  for (const probe of [naive - 26 * 3_600_000, naive, naive + 26 * 3_600_000]) {
    offsets.add(asUtcMillis(zoneParts(rule.zone, probe)) - probe);
  }
  const candidates = [...offsets]
    .map((offset) => naive - offset)
    .filter((instant) => asUtcMillis(zoneParts(rule.zone, instant)) === naive);
  const unique = [...new Set(candidates)];
  if (unique.length === 0)
    return { ok: false, reasonCode: 'nonexistent_local_time' };
  if (unique.length > 1)
    return { ok: false, reasonCode: 'ambiguous_local_time' };
  return { ok: true, utc: new Date(unique[0]) };
}
