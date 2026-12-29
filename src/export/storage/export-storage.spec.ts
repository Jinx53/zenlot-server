import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  exportObjectKey,
  isExportObjectKey,
  LocalExportStorage,
  R2ExportStorage,
} from './export-storage';

const key = () => exportObjectKey(randomUUID(), randomUUID());

describe('export object keys', () => {
  it('accepts the per-attempt key the worker writes, and nothing else', () => {
    expect(isExportObjectKey(key())).toBe(true);
    for (const bad of [
      `exports/${randomUUID()}.xlsx`,
      `exports/${randomUUID()}/../${randomUUID()}.xlsx`,
      `imports/${randomUUID()}/${randomUUID()}.xlsx`,
      `exports/${randomUUID()}/${randomUUID()}.xlsx/x`,
    ]) {
      expect(isExportObjectKey(bad)).toBe(false);
    }
  });
});

describe('LocalExportStorage', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'export-storage-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('stores, reads and deletes a per-attempt file in one flat folder', async () => {
    const storage = new LocalExportStorage(join(dir, 'nested'));
    const k = key();
    await storage.put(k, Buffer.from('xlsx bytes'));
    expect((await storage.read(k)).toString()).toBe('xlsx bytes');
    expect(await readdir(join(dir, 'nested'))).toEqual([
      k.replaceAll('/', '_'),
    ]);
    await storage.delete(k);
    await storage.delete(k);
    expect(await readdir(join(dir, 'nested'))).toEqual([]);
  });

  it('refuses a key outside the export format', async () => {
    const storage = new LocalExportStorage(dir);
    await expect(
      storage.put('exports/../../etc/passwd', Buffer.from('x')),
    ).rejects.toThrow('Invalid key');
  });
});

describe('R2ExportStorage', () => {
  it('sends put, read and delete for a per-attempt key, with an upload timeout', async () => {
    const send = jest.fn().mockImplementation((command: unknown) =>
      Promise.resolve(
        command instanceof GetObjectCommand
          ? {
              Body: { transformToByteArray: async () => new Uint8Array([7]) },
            }
          : {},
      ),
    );
    const storage = new R2ExportStorage(
      { send } as unknown as S3Client,
      'bucket',
    );
    const k = key();
    await storage.put(k, Buffer.from('xlsx'));
    await storage.read(k);
    await storage.delete(k);

    const [put, putOptions] = send.mock.calls[0] as [
      PutObjectCommand,
      { abortSignal?: AbortSignal },
    ];
    expect(put).toBeInstanceOf(PutObjectCommand);
    expect(put.input).toMatchObject({ Bucket: 'bucket', Key: k });
    expect(putOptions.abortSignal).toBeInstanceOf(AbortSignal);
    expect(send.mock.calls[1][0]).toBeInstanceOf(GetObjectCommand);
    const del = send.mock.calls[2][0] as DeleteObjectCommand;
    expect(del).toBeInstanceOf(DeleteObjectCommand);
    expect(del.input).toMatchObject({ Bucket: 'bucket', Key: k });
  });

  it('never sends a key outside the export format', async () => {
    const send = jest.fn();
    const storage = new R2ExportStorage(
      { send } as unknown as S3Client,
      'bucket',
    );
    await expect(
      storage.put(`exports/${randomUUID()}.xlsx`, Buffer.from('x')),
    ).rejects.toThrow('Invalid key');
    await storage.delete('imports/secret.csv');
    expect(send).not.toHaveBeenCalled();
  });
});
