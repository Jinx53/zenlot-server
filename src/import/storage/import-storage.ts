import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Temporary private storage for raw statements (TRD §4). Objects use opaque
 * generated keys, are never exposed through a URL and are deleted as soon as
 * the preview is saved (or the upload fails or is cancelled).
 */
export abstract class ImportStorage {
  abstract put(key: string, bytes: Buffer): Promise<void>;
  abstract get(key: string): Promise<Buffer>;
  /** Idempotent: deleting a missing object succeeds. */
  abstract delete(key: string): Promise<void>;
  abstract healthy(): Promise<boolean>;
}

/** Private Cloudflare R2 bucket over the S3 API. */
export class R2ImportStorage extends ImportStorage {
  private readonly logger = new Logger(R2ImportStorage.name);

  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
  ) {
    super();
  }

  async put(key: string, bytes: Buffer): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: bytes,
        ContentLength: bytes.length,
        ContentType: 'application/octet-stream',
      }),
    );
  }

  async get(key: string): Promise<Buffer> {
    const out = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    const body = out.Body as { transformToByteArray(): Promise<Uint8Array> };
    return Buffer.from(await body.transformToByteArray());
  }

  async delete(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
    );
  }

  async healthy(): Promise<boolean> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return true;
    } catch (error) {
      this.logger.warn(`Import storage unavailable: ${(error as Error).name}`);
      return false;
    }
  }
}

/** Local disk, for local development and tests only (refused in production). */
export class LocalImportStorage extends ImportStorage {
  constructor(private readonly dir: string) {
    super();
  }

  private path(key: string): string {
    if (!/^imports\/[0-9a-f-]{36}$/.test(key)) throw new Error('Invalid key');
    return join(this.dir, key.replace('/', '_'));
  }

  async put(key: string, bytes: Buffer): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFile(this.path(key), bytes, { mode: 0o600 });
  }

  get(key: string): Promise<Buffer> {
    return readFile(this.path(key));
  }

  async delete(key: string): Promise<void> {
    await rm(this.path(key), { force: true });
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

/** Storage that is never healthy: imports stay disabled until R2 is set up. */
export class UnconfiguredImportStorage extends ImportStorage {
  put(): Promise<void> {
    return Promise.reject(new Error('Import storage is not configured'));
  }
  get(): Promise<Buffer> {
    return Promise.reject(new Error('Import storage is not configured'));
  }
  delete(): Promise<void> {
    return Promise.resolve();
  }
  healthy(): Promise<boolean> {
    return Promise.resolve(false);
  }
}

export function createImportStorage(config: ConfigService): ImportStorage {
  const get = (key: string) => config.get<string>(key)?.trim() || undefined;
  const env = (process.env.NODE_ENV ?? '').toLowerCase();
  const production = env === 'production' || env === 'prod';
  if (get('IMPORT_STORAGE') === 'local' && !production) {
    return new LocalImportStorage(
      get('IMPORT_LOCAL_STORAGE_DIR') ?? join(tmpdir(), 'zenlot-import'),
    );
  }
  const accountId = get('IMPORT_R2_ACCOUNT_ID');
  const bucket = get('IMPORT_R2_BUCKET');
  const accessKeyId = get('IMPORT_R2_ACCESS_KEY_ID');
  const secretAccessKey = get('IMPORT_R2_SECRET_ACCESS_KEY');
  if (!accountId || !bucket || !accessKeyId || !secretAccessKey) {
    return new UnconfiguredImportStorage();
  }
  return new R2ImportStorage(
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
