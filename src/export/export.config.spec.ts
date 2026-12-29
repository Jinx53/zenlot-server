import type { ConfigService } from '@nestjs/config';
import { exportConfigured, readExportConfig } from './export.config';

const env = (values: Record<string, string>) =>
  ({ get: (key: string) => values[key] }) as unknown as ConfigService;

describe('readExportConfig', () => {
  it('ships off', () => {
    const c = readExportConfig(env({}));
    expect(c.enabled).toBe(false);
    expect(exportConfigured(c)).toBe(false);
    expect(c).toMatchObject({ maxRows: 50_000, requestsPerHour: 3 });
  });

  it('needs a long secret and an https origin to turn on', () => {
    const on = {
      EXPORT_ENABLED: 'true',
      EXPORT_LINK_SECRET: 'k'.repeat(32),
      EXPORT_PUBLIC_BASE_URL: 'https://api.zenlot.net/',
    };
    const c = readExportConfig(env(on));
    expect(c.publicBaseUrl).toBe('https://api.zenlot.net');
    expect(exportConfigured(c)).toBe(true);
    expect(
      exportConfigured(
        readExportConfig(env({ ...on, EXPORT_LINK_SECRET: 'short' })),
      ),
    ).toBe(false);
    expect(
      exportConfigured(
        readExportConfig(
          env({ ...on, EXPORT_PUBLIC_BASE_URL: 'http://api.zenlot.net' }),
        ),
      ),
    ).toBe(false);
  });

  it('caps the storage URL lifetime at an hour', () => {
    expect(
      readExportConfig(env({ EXPORT_DOWNLOAD_URL_TTL_SECONDS: '99999' }))
        .downloadUrlTtlSeconds,
    ).toBe(3_600);
  });
});
