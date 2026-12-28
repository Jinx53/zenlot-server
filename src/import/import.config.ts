import { ConfigService } from '@nestjs/config';

/** 10 MiB, communicated as 10 MB (TRD §4); matches the Fastify body limit. */
export const IMPORT_MAX_FILE_BYTES = 10 * 1024 * 1024;

export interface ImportConfig {
  enabled: boolean;
  commitEnabled: boolean;
  webEnabled: boolean;
  maxFileBytes: number;
  maxRows: number;
  maxColumns: number;
  parseTimeoutMs: number;
  parserMemoryMb: number;
  maxQueuedReceipts: number;
  uploadsPerHour: number;
  batchSize: number;
  previewTtlMs: number;
  uploadTtlMs: number;
  webOrigins: string[];
  accountKeySecret: string | null;
  accountKeyVersion: number;
}

const bool = (value: string | undefined, fallback = false) =>
  value === undefined || value === ''
    ? fallback
    : ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());

const int = (value: string | undefined, fallback: number, min = 1) => {
  const n = Number(value);
  return Number.isInteger(n) && n >= min ? n : fallback;
};

/**
 * Every import limit and kill switch, read from env. All flags default off:
 * the feature ships dark and is enabled per environment (TRD §12, §14).
 */
export function readImportConfig(config: ConfigService): ImportConfig {
  const get = (key: string) => config.get<string>(key);
  return {
    enabled: bool(get('IMPORT_ENABLED')),
    commitEnabled: bool(get('IMPORT_COMMIT_ENABLED')),
    webEnabled: bool(get('IMPORT_WEB_ENABLED')),
    maxFileBytes: Math.min(
      int(get('IMPORT_MAX_FILE_BYTES'), IMPORT_MAX_FILE_BYTES),
      IMPORT_MAX_FILE_BYTES,
    ),
    maxRows: int(get('IMPORT_MAX_ROWS'), 10_000),
    maxColumns: int(get('IMPORT_MAX_COLUMNS'), 32),
    parseTimeoutMs: int(get('IMPORT_PARSE_TIMEOUT_MS'), 60_000),
    parserMemoryMb: int(get('IMPORT_PARSER_MEMORY_MB'), 128, 32),
    maxQueuedReceipts: int(get('IMPORT_MAX_QUEUED'), 20),
    uploadsPerHour: int(get('IMPORT_UPLOADS_PER_HOUR'), 10),
    batchSize: Math.min(int(get('IMPORT_BATCH_SIZE'), 200), 250),
    previewTtlMs: int(get('IMPORT_PREVIEW_TTL_MS'), 24 * 3_600_000),
    uploadTtlMs: int(get('IMPORT_UPLOAD_TTL_MS'), 15 * 60_000),
    webOrigins: (get('IMPORT_WEB_ORIGINS') ?? '')
      .split(',')
      .map((o) => o.trim())
      .filter(
        (o) =>
          /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(o) ||
          /^http:\/\/localhost(:\d+)?$/.test(o),
      ),
    accountKeySecret: get('IMPORT_ACCOUNT_KEY_SECRET')?.trim() || null,
    accountKeyVersion: int(get('IMPORT_ACCOUNT_KEY_VERSION'), 1),
  };
}
