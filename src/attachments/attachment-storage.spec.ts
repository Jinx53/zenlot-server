import { ConfigService } from '@nestjs/config';
import {
  matchesFileSignature,
  S3AttachmentStorage,
} from './attachment-storage';

describe('Attachment file signatures', () => {
  const bytes = (hex: string) => Buffer.from(hex, 'hex');
  it.each([
    ['image/png', '89504e470d0a1a0a'],
    ['image/jpeg', 'ffd8ff00'],
    ['application/pdf', '255044462d312e37'],
    ['image/heic', '000000186674797068656963000000006d69663168656963'],
  ])('accepts %s magic', (mime, hex) => {
    expect(matchesFileSignature(bytes(hex), mime)).toBe(true);
    expect(matchesFileSignature(bytes('000000'), mime)).toBe(false);
  });
  it('rejects ordinary MP4/AVIF ftyp and mislabeled PDF', () => {
    expect(
      matchesFileSignature(
        bytes('000000186674797069736f6d000000006d70343261766966'),
        'image/heic',
      ),
    ).toBe(false);
    expect(matchesFileSignature(bytes('255044462d312e37'), 'image/png')).toBe(
      false,
    );
  });
  it('only issues short-lived, typed URL for opaque keys', async () => {
    const store = new S3AttachmentStorage(
      new ConfigService({
        STORAGE_PROVIDER: 's3',
        STORAGE_BUCKET: 'isolated',
        STORAGE_REGION: 'us-east-1',
        STORAGE_ENDPOINT: 'http://127.0.0.1:1',
        STORAGE_ACCESS_KEY_ID: 'dummy',
        STORAGE_SECRET_ACCESS_KEY: 'dummy',
      }),
    );
    const put = new URL(
      await store.signUpload(
        'users/owner/attachments/opaque/pending',
        'image/png',
        8,
      ),
    );
    expect(put.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(put.searchParams.get('X-Amz-SignedHeaders')?.split(';')).toEqual(
      expect.arrayContaining(['content-length', 'content-type', 'host']),
    );
    const get = new URL(
      await store.signDownload('users/owner/attachments/opaque'),
    );
    expect(get.searchParams.get('X-Amz-Expires')).toBe('900');
    expect(get.searchParams.get('response-content-disposition')).toBeNull();
    expect(get.pathname).not.toContain('pdf');
  });
});
