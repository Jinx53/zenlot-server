import { ConfigService } from '@nestjs/config';

/** Link and stored file lifetime (SCRUM-101): fixed, not configurable. */
export const EXPORT_LINK_TTL_MS = 24 * 3_600_000;

export interface ExportConfig {
  enabled: boolean;
  /** Rows across every chosen sheet; above it the export is refused. */
  maxRows: number;
  /** Finished .xlsx size; writing stops past it and nothing is sent. */
  maxBytes: number;
  /** Note, journal and reflection text loaded for one export, in characters. */
  maxTextChars: number;
  maxRangeDays: number;
  requestsPerHour: number;
  /** Exports queued or generating across all users. */
  maxQueued: number;
  /** HMAC key for download links; the feature stays off without it. */
  linkSecret: string | null;
  /** Public origin of this API, used to build the emailed link. */
  publicBaseUrl: string | null;
  /** Lifetime of the storage URL a valid link redirects to. */
  downloadUrlTtlSeconds: number;
}

const bool = (value: string | undefined) =>
  ['1', 'true', 'yes', 'on'].includes((value ?? '').trim().toLowerCase());

const int = (value: string | undefined, fallback: number, min = 1) => {
  const n = Number(value);
  return Number.isInteger(n) && n >= min ? n : fallback;
};

const origin = (value: string | undefined): string | null => {
  const v = value?.trim().replace(/\/+$/, '');
  if (!v) return null;
  return /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(v) ||
    /^http:\/\/localhost(:\d+)?$/.test(v)
    ? v
    : null;
};

/**
 * Every export limit and kill switch, read from env. EXPORT_ENABLED defaults
 * off: the feature ships dark and is turned on per environment once R2,
 * the link secret and the public URL are set.
 */
export function readExportConfig(config: ConfigService): ExportConfig {
  const get = (key: string) => config.get<string>(key);
  const linkSecret = get('EXPORT_LINK_SECRET')?.trim() || null;
  return {
    enabled: bool(get('EXPORT_ENABLED')),
    maxRows: int(get('EXPORT_MAX_ROWS'), 50_000),
    maxBytes: int(get('EXPORT_MAX_BYTES'), 20 * 1024 * 1024),
    maxTextChars: int(get('EXPORT_MAX_TEXT_CHARS'), 8_000_000),
    maxRangeDays: int(get('EXPORT_MAX_RANGE_DAYS'), 3_660),
    requestsPerHour: int(get('EXPORT_REQUESTS_PER_HOUR'), 3),
    maxQueued: int(get('EXPORT_MAX_QUEUED'), 20),
    // A short secret makes the link guessable offline: treat it as unset.
    linkSecret: linkSecret && linkSecret.length >= 32 ? linkSecret : null,
    publicBaseUrl: origin(get('EXPORT_PUBLIC_BASE_URL')),
    downloadUrlTtlSeconds: Math.min(
      int(get('EXPORT_DOWNLOAD_URL_TTL_SECONDS'), 300),
      3_600,
    ),
  };
}

/** Whether the server can actually serve exports right now. */
export const exportConfigured = (c: ExportConfig) =>
  c.enabled && !!c.linkSecret && !!c.publicBaseUrl;
