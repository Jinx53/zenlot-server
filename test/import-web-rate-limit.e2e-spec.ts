import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { AuditService } from '../src/audit/audit.service';
import {
  ImportController,
  ImportWebSessionController,
} from '../src/import/import.controller';
import { IMPORT_CONFIG } from '../src/import/import-pipeline.service';
import { ImportService } from '../src/import/import.service';
import { ImportUndoService } from '../src/import/undo.service';
import { ImportAuthGuard } from '../src/import/web/import-auth.guard';
import { ImportWebSessionService } from '../src/import/web/web-session.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { UserService } from '../src/user/user.service';

/**
 * Web uploader sign-in limits behind the production proxy (SCRUM-103), with
 * the app's own bootstrap settings: `trustProxy: true` and the global
 * @fastify/rate-limit keyed by `req.ip`, as in src/main.ts. Nginx appends the
 * client's X-Forwarded-For and overwrites X-Real-IP with the address it saw.
 */
const WEB_ORIGIN = 'https://import.zenlot.test';
const PROXY = '127.0.0.1';

describe('MT4 web uploader sign-in limits (e2e)', () => {
  let app: NestFastifyApplication;
  let email = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ImportController, ImportWebSessionController],
      providers: [
        { provide: ImportService, useValue: {} },
        { provide: ImportUndoService, useValue: {} },
        {
          provide: PrismaService,
          // Every email is new here, so the per-email count is always 1.
          useValue: {
            $queryRaw: jest
              .fn()
              .mockResolvedValue([{ attempts: 1, windowStart: new Date() }]),
          },
        },
        {
          provide: UserService,
          useValue: {
            validateUser: jest.fn().mockResolvedValue(null),
            findByEmail: jest.fn().mockResolvedValue(null),
          },
        },
        { provide: AuditService, useValue: { log: jest.fn() } },
        {
          provide: ConfigService,
          useValue: new ConfigService({ JWT_SECRET: 'e2e-only-secret' }),
        },
        {
          provide: IMPORT_CONFIG,
          useValue: {
            enabled: true,
            webEnabled: true,
            webOrigins: [WEB_ORIGIN],
          },
        },
        ImportWebSessionService,
        ImportAuthGuard,
      ],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ trustProxy: true, bodyLimit: 10485760 }),
    );
    // Mirrors src/main.ts.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-require-imports
    await app.register(require('@fastify/rate-limit'), {
      max: 100,
      timeWindow: '1 minute',
      keyGenerator: (req: { ip: string }) => req.ip,
      skipOnError: true,
    });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterAll(() => app.close());

  const attempt = (headers: Record<string, string>) =>
    app.inject({
      method: 'POST',
      url: '/import/v1/web-session/signin',
      // A new email each time, so only the per-address limit is in play.
      payload: {
        email: `trader${++email}@zenlot.test`,
        password: 'wrong-pass',
      },
      remoteAddress: PROXY,
      headers: { origin: WEB_ORIGIN, ...headers },
    });

  it('keeps counting one caller who rotates the forwarded chain', async () => {
    const real = '203.0.113.7';
    for (let i = 0; i < 8; i++) {
      const res = await attempt({
        'x-forwarded-for': `10.9.8.${i}, ${real}`,
        'x-real-ip': real,
      });
      expect(res.statusCode).toBe(401);
    }
    for (let i = 8; i < 12; i++) {
      const res = await attempt({
        'x-forwarded-for': `10.9.8.${i}, ${real}`,
        'x-real-ip': real,
      });
      expect(res.statusCode).toBe(429);
    }
    // Another real caller behind the same proxy is not affected.
    const other = await attempt({
      'x-forwarded-for': `10.9.8.1, 203.0.113.8`,
      'x-real-ip': '203.0.113.8',
    });
    expect(other.statusCode).toBe(401);
  });

  it('falls back to the TCP peer when the proxy header is missing or malformed', async () => {
    for (let i = 0; i < 8; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/import/v1/web-session/signin',
        payload: { email: `peer${i}@zenlot.test`, password: 'wrong-pass' },
        remoteAddress: '192.0.2.50',
        headers: {
          origin: WEB_ORIGIN,
          'x-forwarded-for': `10.1.1.${i}`,
          'x-real-ip': i % 2 ? 'not-an-ip' : '',
        },
      });
      expect(res.statusCode).toBe(401);
    }
    const blocked = await app.inject({
      method: 'POST',
      url: '/import/v1/web-session/signin',
      payload: { email: 'peer-last@zenlot.test', password: 'wrong-pass' },
      remoteAddress: '192.0.2.50',
      headers: { origin: WEB_ORIGIN, 'x-forwarded-for': '10.1.1.99' },
    });
    expect(blocked.statusCode).toBe(429);
  });
});
