import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export const STORAGE = Symbol('STORAGE');
export const UPLOAD_URL_SECONDS = 5 * 60;
export const DOWNLOAD_URL_SECONDS = 15 * 60;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS = 10;
export const ATTACHMENT_MIME = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/heic',
] as const;

export type AttachmentMime = (typeof ATTACHMENT_MIME)[number];

export interface AttachmentStorage {
  signUpload(
    key: string,
    contentType: string,
    byteSize: number,
  ): Promise<string>;
  signDownload(key: string): Promise<string>;
  head(key: string): Promise<{ byteSize: number; etag: string } | null>;
  promote(
    uploadKey: string,
    objectKey: string,
    etag: string,
    contentType: string,
    filename: string,
  ): Promise<void>;
  prefix(key: string): Promise<Uint8Array>;
  delete(key: string): Promise<void>;
}

/** One private S3-compatible adapter for both R2 and S3. URLs never go in the DB. */
@Injectable()
export class S3AttachmentStorage implements AttachmentStorage {
  private readonly client?: S3Client;
  private readonly bucket?: string;

  constructor(config: ConfigService) {
    const provider = config.get<string>('STORAGE_PROVIDER');
    this.bucket = config.get<string>('STORAGE_BUCKET');
    const region = config.get<string>('STORAGE_REGION');
    const endpoint = config.get<string>('STORAGE_ENDPOINT');
    const accessKeyId = config.get<string>('STORAGE_ACCESS_KEY_ID');
    const secretAccessKey = config.get<string>('STORAGE_SECRET_ACCESS_KEY');
    if (
      !this.bucket ||
      !region ||
      (provider !== 'r2' && provider !== 's3') ||
      (provider === 'r2' && (!endpoint || !accessKeyId || !secretAccessKey)) ||
      Boolean(accessKeyId) !== Boolean(secretAccessKey)
    )
      return;
    this.client = new S3Client({
      region,
      endpoint: endpoint || undefined,
      forcePathStyle: Boolean(endpoint),
      ...(accessKeyId && secretAccessKey
        ? { credentials: { accessKeyId, secretAccessKey } }
        : {}),
      maxAttempts: 1,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  private target(key: string) {
    if (!this.client || !this.bucket) {
      throw new ServiceUnavailableException({
        code: 'ATTACHMENT_STORAGE_UNAVAILABLE',
        message: 'Attachment storage is temporarily unavailable.',
      });
    }
    return { client: this.client, params: { Bucket: this.bucket, Key: key } };
  }

  signUpload(key: string, contentType: string, byteSize: number) {
    const { client, params } = this.target(key);
    return getSignedUrl(
      client,
      new PutObjectCommand({
        ...params,
        ContentType: contentType,
        ContentLength: byteSize,
      }),
      {
        expiresIn: UPLOAD_URL_SECONDS,
        signableHeaders: new Set(['content-type', 'content-length']),
      },
    );
  }

  signDownload(key: string) {
    const { client, params } = this.target(key);
    // Canonical Content-Type/Disposition/Cache-Control are set on immutable
    // ready objects at promotion. The bearer URL contains no original filename.
    return getSignedUrl(client, new GetObjectCommand(params), {
      expiresIn: DOWNLOAD_URL_SECONDS,
    });
  }

  async head(key: string) {
    const { client, params } = this.target(key);
    try {
      const result = await client.send(new HeadObjectCommand(params), {
        abortSignal: AbortSignal.timeout(4000),
      });
      if (result.ContentLength === undefined || !result.ETag)
        throw new Error('Missing object metadata');
      return { byteSize: result.ContentLength, etag: result.ETag };
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        '$metadata' in error &&
        (error as { $metadata?: { httpStatusCode?: number } }).$metadata
          ?.httpStatusCode === 404
      )
        return null;
      throw error;
    }
  }

  async promote(
    uploadKey: string,
    objectKey: string,
    etag: string,
    contentType: string,
    filename: string,
  ) {
    const { client, params } = this.target(objectKey);
    // RFC5987 encoding avoids raw header injection and handles non-ASCII names.
    const safeName = encodeURIComponent(filename).replace(
      /[!'()*]/g,
      (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
    );
    await client.send(
      new CopyObjectCommand({
        ...params,
        CopySource: `${params.Bucket}/${uploadKey.split('/').map(encodeURIComponent).join('/')}`,
        CopySourceIfMatch: etag,
        MetadataDirective: 'REPLACE',
        ContentType: contentType,
        ContentDisposition: `inline; filename*=UTF-8''${safeName}`,
        CacheControl: 'private, no-store',
      }),
      { abortSignal: AbortSignal.timeout(4000) },
    );
  }

  async prefix(key: string) {
    const { client, params } = this.target(key);
    const result = await client.send(
      new GetObjectCommand({ ...params, Range: 'bytes=0-63' }),
      {
        abortSignal: AbortSignal.timeout(4000),
      },
    );
    if (!result.Body) throw new Error('Missing object body');
    return result.Body.transformToByteArray();
  }

  async delete(key: string) {
    const { client, params } = this.target(key);
    await client.send(new DeleteObjectCommand(params), {
      abortSignal: AbortSignal.timeout(4000),
    });
  }
}

/** Compare actual bytes, not extension or client-declared HEAD metadata. */
export function matchesFileSignature(bytes: Uint8Array, type: string): boolean {
  const begins = (...head: number[]) =>
    head.every((byte, index) => bytes[index] === byte);
  if (type === 'image/jpeg') return begins(0xff, 0xd8, 0xff);
  if (type === 'image/png')
    return begins(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
  if (type === 'application/pdf') return begins(0x25, 0x50, 0x44, 0x46, 0x2d);
  if (type === 'image/heic') {
    // ISO BMFF ftyp box: require a HEIC brand (not arbitrary MP4/AVIF).
    const data = Buffer.from(bytes);
    if (data.length < 12 || data.toString('ascii', 4, 8) !== 'ftyp')
      return false;
    const boxEnd = Math.min(data.readUInt32BE(0), data.length);
    if (boxEnd < 16) return false;
    const isHeic = (offset: number) =>
      ['heic', 'heix', 'hevc', 'hevx'].includes(
        data.toString('ascii', offset, offset + 4),
      );
    if (isHeic(8)) return true;
    for (let offset = 16; offset + 4 <= boxEnd; offset += 4)
      if (isHeic(offset)) return true;
  }
  return false;
}
