import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { XLSX_CONTENT_TYPE } from '../export.constants';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** `exports/<exportId>/<attempt>.xlsx`, both UUIDs; nothing else is touched. */
const KEY = new RegExp(`^exports/${UUID}/${UUID}\\.xlsx$`);

export const isExportObjectKey = (key: string) => KEY.test(key);

/** Each worker attempt writes its own object, so attempts never overwrite each other. */
export const exportObjectKey = (exportId: string, attempt: string) =>
  `exports/${exportId}/${attempt}.xlsx`;

/**
 * An upload is abandoned after this long. Cleanup treats a file as possibly
 * still arriving until well after it (see EXPORT_LATE_WRITE_MS).
 */
export const EXPORT_UPLOAD_TIMEOUT_MS = 5 * 60_000;

/**
 * How long after a file is recorded an upload of it could still land. Well
 * past the upload timeout, so a record outlives any upload it describes.
 */
export const EXPORT_LATE_WRITE_MS = 30 * 60_000;

/**
 * Private storage for finished report exports (SCRUM-101). Objects use the
 * export id as an opaque key, are reachable only through a short-lived
 * signed URL handed out after the emailed link is verified, and are deleted
 * when the link expires.
 */
export abstract class ExportStorage {
  abstract put(key: string, bytes: Buffer): Promise<void>;
  /** Idempotent: deleting a missing object succeeds. */
  abstract delete(key: string): Promise<void>;
  /**
   * A short-lived URL that downloads the object under `filename`, or null
   * when this storage serves bytes itself (local development).
   */
  abstract signedDownloadUrl(
    key: string,
    filename: string,
    ttlSeconds: number,
  ): Promise<string | null>;
  abstract read(key: string): Promise<Buffer>;
  abstract healthy(): Promise<boolean>;
}

const contentDisposition = (filename: string) =>
  `attachment; filename="${filename.replace(/[^A-Za-z0-9._-]/g, '_')}"`;

/** Private Cloudflare R2 bucket over the S3 API. */
export class R2ExportStorage extends ExportStorage {
  private readonly logger = new Logger(R2ExportStorage.name);

  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
  ) {
    super();
  }

  async put(key: string, bytes: Buffer): Promise<void> {
    if (!KEY.test(key)) throw new Error('Invalid key');
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: bytes,
        ContentLength: bytes.length,
        ContentType: XLSX_CONTENT_TYPE,
      }),
      { abortSignal: AbortSignal.timeout(EXPORT_UPLOAD_TIMEOUT_MS) },
    );
  }

  async delete(key: string): Promise<void> {
    if (!KEY.test(key)) return;
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
    );
  }

  signedDownloadUrl(
    key: string,
    filename: string,
    ttlSeconds: number,
  ): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ResponseContentType: XLSX_CONTENT_TYPE,
        ResponseContentDisposition: contentDisposition(filename),
      }),
      { expiresIn: ttlSeconds },
    );
  }

  async read(key: string): Promise<Buffer> {
    if (!KEY.test(key)) throw new Error('Invalid key');
    const out = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    const body = out.Body as { transformToByteArray(): Promise<Uint8Array> };
    return Buffer.from(await body.transformToByteArray());
  }

  async healthy(): Promise<boolean> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return true;
    } catch (error) {
      this.logger.warn(`Export storage unavailable: ${(error as Error).name}`);
      return false;
    }
  }
}

/** Local disk, for local development and tests only (refused in production). */
export class LocalExportStorage extends ExportStorage {
  constructor(private readonly dir: string) {
    super();
  }

  private path(key: string): string {
    if (!KEY.test(key)) throw new Error('Invalid key');
    // One flat folder: the key's two separators become underscores.
    return join(this.dir, key.replaceAll('/', '_'));
  }

  async put(key: string, bytes: Buffer): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFile(this.path(key), bytes, { mode: 0o600 });
  }

  async delete(key: string): Promise<void> {
    if (!KEY.test(key)) return;
    await rm(this.path(key), { force: true });
  }

  signedDownloadUrl(): Promise<null> {
    return Promise.resolve(null);
  }

  read(key: string): Promise<Buffer> {
    return readFile(this.path(key));
  }

  async healthy(): Promise<boolean> {
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      return true;
    } catch {
      return false;
    }
  }
}

/** Storage that is never healthy: exports stay unavailable until R2 is set up. */
export class UnconfiguredExportStorage extends ExportStorage {
  put(): Promise<void> {
    return Promise.reject(new Error('Export storage is not configured'));
  }
  delete(): Promise<void> {
    return Promise.resolve();
  }
  signedDownloadUrl(): Promise<null> {
    return Promise.reject(new Error('Export storage is not configured'));
  }
  read(): Promise<Buffer> {
    return Promise.reject(new Error('Export storage is not configured'));
  }
  healthy(): Promise<boolean> {
    return Promise.resolve(false);
  }
}

/**
 * Uses the R2 account the MT4 import already uses (IMPORT_R2_*). Exports can
 * live in their own bucket (EXPORT_R2_BUCKET); otherwise they share the
 * import bucket under the `exports/` prefix.
 */
export function createExportStorage(config: ConfigService): ExportStorage {
  const get = (key: string) => config.get<string>(key)?.trim() || undefined;
  const env = (process.env.NODE_ENV ?? '').toLowerCase();
  const production = env === 'production' || env === 'prod';
  if (get('EXPORT_STORAGE') === 'local' && !production) {
    return new LocalExportStorage(
      get('EXPORT_LOCAL_STORAGE_DIR') ?? join(tmpdir(), 'zenlot-export'),
    );
  }
  const accountId = get('IMPORT_R2_ACCOUNT_ID');
  const bucket = get('EXPORT_R2_BUCKET') ?? get('IMPORT_R2_BUCKET');
  const accessKeyId = get('IMPORT_R2_ACCESS_KEY_ID');
  const secretAccessKey = get('IMPORT_R2_SECRET_ACCESS_KEY');
  if (!accountId || !bucket || !accessKeyId || !secretAccessKey) {
    return new UnconfiguredExportStorage();
  }
  return new R2ExportStorage(
    new S3Client({
      region: 'auto',
      endpoint:
        get('IMPORT_R2_ENDPOINT') ??
        `https://${accountId}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle: true,
    }),
    bucket,
  );
}
