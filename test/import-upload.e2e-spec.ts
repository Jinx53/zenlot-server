import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
  ValidationPipe,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import {
  ImportController,
  ImportWebSessionController,
} from '../src/import/import.controller';
import { IMPORT_CONFIG } from '../src/import/import-pipeline.service';
import { IMPORT_MAX_FILE_BYTES } from '../src/import/import.config';
import { ImportError } from '../src/import/import.constants';
import { ImportService, UploadedReport } from '../src/import/import.service';
import { ImportUndoService } from '../src/import/undo.service';
import { ImportAuthGuard } from '../src/import/web/import-auth.guard';
import { ImportWebSessionService } from '../src/import/web/web-session.service';
import { AuditService } from '../src/audit/audit.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { UserService } from '../src/user/user.service';

/**
 * HTTP boundary of the MT4 import (SCRUM-94): multipart limits as registered
 * in src/main.ts, auth by app header or web cookie, CSRF on cookie writes,
 * and single-use web sign-in codes. Services below the controller are stubs.
 */
const WEB_ORIGIN = 'https://import.zenlot.test';
const user = {
  id: '11111111-1111-4111-8111-111111111111',
  authVersion: 3,
  deletedAt: null,
};

@Injectable()
class FakeAppAuthGuard implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    const req = ctx
      .switchToHttp()
      .getRequest<{ headers: Record<string, string>; user?: unknown }>();
    if (req.headers.accesstoken === 'good-token') req.user = user;
    return true;
  }
}

const codes = new Map<
  string,
  {
    userId: string;
    authVersion: number;
    expiresAt: Date;
    consumedAt: Date | null;
  }
>();
const webSessions = new Map<
  string,
  {
    id: string;
    userId: string;
    csrfHash: string;
    expiresAt: Date;
    revokedAt: Date | null;
  }
>();
const auditRows: { action: string; resourceId?: string; at: Date }[] = [];
const throttle = new Map<string, { windowStart: Date; attempts: number }>();
const prisma = {
  importWebCode: {
    create: jest.fn(({ data }) => {
      codes.set(data.codeHash, { ...data, consumedAt: null });
      return Promise.resolve(data);
    }),
    deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    updateMany: jest.fn(({ where, data }) => {
      const row = codes.get(where.codeHash);
      if (!row || row.consumedAt || row.expiresAt <= where.expiresAt.gt)
        return Promise.resolve({ count: 0 });
      row.consumedAt = data.consumedAt;
      return Promise.resolve({ count: 1 });
    }),
    findUniqueOrThrow: jest.fn(({ where }) =>
      Promise.resolve(codes.get(where.codeHash)),
    ),
  },
  importWebSession: {
    create: jest.fn(({ data }) => {
      webSessions.set(data.id, { ...data, revokedAt: null });
      return Promise.resolve(data);
    }),
    deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    findUnique: jest.fn(({ where }) =>
      Promise.resolve(webSessions.get(where.id) ?? null),
    ),
    updateMany: jest.fn(({ where, data }) => {
      let count = 0;
      for (const row of webSessions.values()) {
        if (row.csrfHash === where.csrfHash && !row.revokedAt) {
          row.revokedAt = data.revokedAt;
          count++;
        }
      }
      return Promise.resolve({ count });
    }),
  },
  // Per-email attempt reservation, one call at a time like the row lock.
  $queryRaw: jest.fn((query: { values: unknown[] }) => {
    const key = String(query.values[0]);
    const row = throttle.get(key) ?? { windowStart: new Date(), attempts: 0 };
    row.attempts += 1;
    throttle.set(key, row);
    return Promise.resolve([{ ...row }]);
  }),
  importWebSignInThrottle: {
    deleteMany: jest.fn(({ where }: { where: { key?: string } }) => {
      if (where.key) throttle.delete(where.key);
      return Promise.resolve({ count: 0 });
    }),
  },
  user: { findUnique: jest.fn().mockResolvedValue(user) },
};
const users = {
  validateUser: jest.fn((email: string, password: string) =>
    Promise.resolve(
      email === 'trader@zenlot.test' && password === 'right-password'
        ? { ...user }
        : null,
    ),
  ),
  findByEmail: jest.fn((email: string) =>
    Promise.resolve(email === 'trader@zenlot.test' ? user : null),
  ),
};
const audit = {
  log: jest.fn((row: { action: string; resourceId?: string }) => {
    auditRows.push({ ...row, at: new Date() });
    return Promise.resolve();
  }),
};

describe('MT4 import HTTP boundary (e2e)', () => {
  let app: NestFastifyApplication;
  const received: UploadedReport[] = [];
  const imports = {
    capabilities: jest.fn().mockResolvedValue({ enabled: true }),
    cancel: jest.fn().mockResolvedValue({ status: 'CANCELLED' }),
    getSession: jest.fn().mockResolvedValue({
      receiptId: 'r1',
      status: 'PREVIEW_READY',
      errorCode: null,
      version: 3,
      samples: [{ symbol: 'EURUSD', pnl: 12.5 }],
    }),
    listItems: jest.fn().mockResolvedValue({ items: [] }),
    review: jest.fn().mockResolvedValue({ version: 4 }),
    confirm: jest.fn().mockResolvedValue({ status: 'CONFIRMING' }),
    listReceipts: jest.fn().mockResolvedValue({ receipts: [] }),
    createSession: jest.fn(
      async (
        _userId: string,
        input: { read: () => Promise<UploadedReport> },
      ) => {
        const upload = await input.read();
        received.push(upload);
        if (upload.truncated)
          throw new ImportError(HttpStatus.PAYLOAD_TOO_LARGE, 'file_too_large');
        return { receiptId: 'r1', status: 'QUEUED' };
      },
    ),
  };

  const undo = {
    preview: jest.fn().mockResolvedValue({}),
    undo: jest.fn().mockResolvedValue({ status: 'UNDOING' }),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ImportController, ImportWebSessionController],
      providers: [
        { provide: APP_GUARD, useClass: FakeAppAuthGuard },
        { provide: ImportService, useValue: imports },
        { provide: ImportUndoService, useValue: undo },
        { provide: PrismaService, useValue: prisma },
        { provide: UserService, useValue: users },
        { provide: AuditService, useValue: audit },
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
      new FastifyAdapter({ bodyLimit: 10485760 }),
    );
    // Mirrors src/main.ts.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-require-imports
    await app.register(require('@fastify/multipart'), {
      limits: {
        fileSize: IMPORT_MAX_FILE_BYTES,
        files: 1,
        fields: 4,
        parts: 5,
        fieldSize: 1024,
        headerPairs: 100,
      },
      throwFileSizeLimit: false,
    });
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterAll(() => app.close());

  const multipart = (size: number, surface = 'web') => {
    const boundary = '----zenlote2e';
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="surface"\r\n\r\n${surface}\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="statement.htm"\r\nContent-Type: text/html\r\n\r\n`,
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    return {
      payload: Buffer.concat([head, Buffer.alloc(size, 0x61), tail]),
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    };
  };

  it('accepts a report of exactly 10 MiB', async () => {
    const { payload, headers } = multipart(IMPORT_MAX_FILE_BYTES);
    const res = await app.inject({
      method: 'POST',
      url: '/import/v1/sessions',
      payload,
      headers: {
        ...headers,
        accesstoken: 'good-token',
        'idempotency-key': 'key-exact-limit',
      },
    });
    expect(res.statusCode).toBe(202);
    expect(received.at(-1)).toMatchObject({ truncated: false });
    expect(received.at(-1)?.bytes.length).toBe(IMPORT_MAX_FILE_BYTES);
  });

  it('rejects 10 MiB + 1 byte whole with 413', async () => {
    const { payload, headers } = multipart(IMPORT_MAX_FILE_BYTES + 1);
    const res = await app.inject({
      method: 'POST',
      url: '/import/v1/sessions',
      payload,
      headers: {
        ...headers,
        accesstoken: 'good-token',
        'idempotency-key': 'key-over-limit',
      },
    });
    expect(res.statusCode).toBe(413);
    expect(res.json()).toMatchObject({ code: 'file_too_large' });
    expect(received.at(-1)?.truncated).toBe(true);
  });

  it('requires an idempotency key, multipart and sign-in', async () => {
    const { payload, headers } = multipart(10);
    const noKey = await app.inject({
      method: 'POST',
      url: '/import/v1/sessions',
      payload,
      headers: { ...headers, accesstoken: 'good-token' },
    });
    expect(noKey.json()).toMatchObject({ code: 'idempotency_key_required' });
    const json = await app.inject({
      method: 'POST',
      url: '/import/v1/sessions',
      payload: { a: 1 },
      headers: {
        accesstoken: 'good-token',
        'idempotency-key': 'key-json-body',
      },
    });
    expect(json.statusCode).toBe(415);
    const anon = await app.inject({
      method: 'GET',
      url: '/import/v1/capabilities',
    });
    expect(anon.statusCode).toBe(401);
    expect(anon.json()).toMatchObject({ code: 'not_signed_in' });
  });

  it('trades a single-use code for an import-only cookie with CSRF on writes', async () => {
    const codeRes = await app.inject({
      method: 'POST',
      url: '/import/v1/web-session/code',
      headers: { accesstoken: 'good-token' },
    });
    expect(codeRes.statusCode).toBe(201);
    const { code } = codeRes.json<{ code: string }>();

    const wrongOrigin = await app.inject({
      method: 'POST',
      url: '/import/v1/web-session/exchange',
      payload: { code },
      headers: { origin: 'https://evil.test' },
    });
    expect(wrongOrigin.statusCode).toBe(403);

    const ex = await app.inject({
      method: 'POST',
      url: '/import/v1/web-session/exchange',
      payload: { code },
      headers: { origin: WEB_ORIGIN },
    });
    expect(ex.statusCode).toBe(200);
    const cookie = String(ex.headers['set-cookie']);
    expect(cookie).toMatch(
      /^zl_import=[^;]+; Path=\/import\/v1; HttpOnly; Secure; SameSite=Strict; Max-Age=1800$/,
    );
    const { csrfToken } = ex.json<{ csrfToken: string }>();
    expect(JSON.stringify(ex.json())).not.toContain(
      cookie.split(';')[0].split('=')[1],
    );

    const replay = await app.inject({
      method: 'POST',
      url: '/import/v1/web-session/exchange',
      payload: { code },
      headers: { origin: WEB_ORIGIN },
    });
    expect(replay.statusCode).toBe(401);

    const jar = cookie.split(';')[0];
    const read = await app.inject({
      method: 'GET',
      url: '/import/v1/capabilities',
      headers: { cookie: jar },
    });
    expect(read.statusCode).toBe(200);

    const upload = multipart(10);
    const noCsrf = await app.inject({
      method: 'POST',
      url: '/import/v1/sessions',
      payload: upload.payload,
      headers: {
        ...upload.headers,
        cookie: jar,
        origin: WEB_ORIGIN,
        'idempotency-key': 'key-web-no-csrf',
      },
    });
    expect(noCsrf.statusCode).toBe(401);
    const ok = await app.inject({
      method: 'POST',
      url: '/import/v1/sessions',
      payload: upload.payload,
      headers: {
        ...upload.headers,
        cookie: jar,
        origin: WEB_ORIGIN,
        'x-csrf-token': csrfToken,
        'idempotency-key': 'key-web-csrf',
      },
    });
    expect(ok.statusCode).toBe(202);

    // The import cookie is no access token anywhere else.
    user.authVersion = 4; // e.g. signed out everywhere
    const revoked = await app.inject({
      method: 'GET',
      url: '/import/v1/capabilities',
      headers: { cookie: jar },
    });
    expect(revoked.statusCode).toBe(401);
  });
  it('signs in a direct visit to an import-only cookie without ending app sessions', async () => {
    user.authVersion = 7;
    const body = { email: 'trader@zenlot.test', password: 'right-password' };

    const wrongOrigin = await app.inject({
      method: 'POST',
      url: '/import/v1/web-session/signin',
      payload: body,
      headers: { origin: 'https://evil.test' },
    });
    expect(wrongOrigin.statusCode).toBe(403);
    expect(wrongOrigin.json()).toMatchObject({ code: 'origin_not_allowed' });
    expect(users.validateUser).not.toHaveBeenCalled();

    const wrongPassword = await app.inject({
      method: 'POST',
      url: '/import/v1/web-session/signin',
      payload: { ...body, password: 'wrong-password' },
      headers: { origin: WEB_ORIGIN },
    });
    expect(wrongPassword.statusCode).toBe(401);
    expect(wrongPassword.json()).toMatchObject({ code: 'invalid_credentials' });
    expect(wrongPassword.headers['set-cookie']).toBeUndefined();
    expect(audit.log).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'IMPORT_WEB_SIGNIN_FAILED',
        userId: user.id,
      }),
    );
    expect(JSON.stringify(audit.log.mock.calls)).not.toContain(
      'wrong-password',
    );

    const ok = await app.inject({
      method: 'POST',
      url: '/import/v1/web-session/signin',
      payload: body,
      headers: { origin: WEB_ORIGIN },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    const cookie = String(ok.headers['set-cookie']);
    expect(cookie).toMatch(
      /^zl_import=[^;]+; Path=\/import\/v1; HttpOnly; Secure; SameSite=Strict; Max-Age=1800$/,
    );
    const { csrfToken } = ok.json<{ csrfToken: string }>();
    expect(csrfToken).toMatch(/^[A-Za-z0-9_-]{32}$/);
    // No app token is issued, and the app's sessions are untouched.
    expect(Object.keys(ok.json<object>()).sort()).toEqual([
      'csrfToken',
      'expiresInSeconds',
    ]);
    expect(user.authVersion).toBe(7);
    expect(audit.log).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: 'IMPORT_WEB_SIGNIN_SUCCESS' }),
    );

    const jar = cookie.split(';')[0];
    const read = await app.inject({
      method: 'GET',
      url: '/import/v1/capabilities',
      headers: { cookie: jar },
    });
    expect(read.statusCode).toBe(200);

    const noCsrf = await app.inject({
      method: 'POST',
      url: '/import/v1/web-session/signout',
      headers: { cookie: jar, origin: WEB_ORIGIN },
    });
    expect(noCsrf.statusCode).toBe(400);
    expect(noCsrf.json()).toMatchObject({ code: 'csrf_required' });
    expect(noCsrf.headers['set-cookie']).toBeUndefined();

    const out = await app.inject({
      method: 'POST',
      url: '/import/v1/web-session/signout',
      headers: { cookie: jar, origin: WEB_ORIGIN, 'x-csrf-token': csrfToken },
    });
    expect(out.statusCode).toBe(200);
    expect(out.json()).toEqual({ signedOut: true });
    // Revoked server-side; no Set-Cookie that could land on a newer session.
    expect(out.headers['set-cookie']).toBeUndefined();
    const replay = await app.inject({
      method: 'GET',
      url: '/import/v1/capabilities',
      headers: { cookie: jar },
    });
    expect(replay.statusCode).toBe(401);
    expect(replay.json()).toMatchObject({ code: 'not_signed_in' });
  });

  it.each(['before', 'after'])(
    'never ends a newer tab session when an old tab signs out (answer arrives %s the new cookie)',
    async () => {
      user.authVersion = 8;
      const signIn = () =>
        app.inject({
          method: 'POST',
          url: '/import/v1/web-session/signin',
          payload: { email: 'trader@zenlot.test', password: 'right-password' },
          headers: { origin: WEB_ORIGIN },
        });
      const a = await signIn();
      const oldJar = String(a.headers['set-cookie']).split(';')[0];
      const oldCsrf = a.json<{ csrfToken: string }>().csrfToken;
      const b = await signIn();
      const newerJar = String(b.headers['set-cookie']).split(';')[0];

      // Whichever cookie the browser sends with it, the answer sets none, so
      // it can't overwrite the newer cookie however late it lands.
      for (const jar of [oldJar, newerJar]) {
        const out = await app.inject({
          method: 'POST',
          url: '/import/v1/web-session/signout',
          headers: { cookie: jar, origin: WEB_ORIGIN, 'x-csrf-token': oldCsrf },
        });
        expect(out.json()).toEqual({ signedOut: true });
        expect(out.headers['set-cookie']).toBeUndefined();
      }
      const newer = await app.inject({
        method: 'GET',
        url: '/import/v1/capabilities',
        headers: { cookie: newerJar },
      });
      expect(newer.statusCode).toBe(200);
      const old = await app.inject({
        method: 'GET',
        url: '/import/v1/capabilities',
        headers: { cookie: oldJar },
      });
      expect(old.statusCode).toBe(401);
    },
  );

  it.each(['code', 'signin'])(
    'keeps review, confirm, undo, items and receipts app-only for a %s cookie',
    async (way) => {
      user.authVersion = 9;
      let session: Awaited<ReturnType<typeof app.inject>>;
      if (way === 'code') {
        const codeRes = await app.inject({
          method: 'POST',
          url: '/import/v1/web-session/code',
          headers: { accesstoken: 'good-token' },
        });
        session = await app.inject({
          method: 'POST',
          url: '/import/v1/web-session/exchange',
          payload: { code: codeRes.json<{ code: string }>().code },
          headers: { origin: WEB_ORIGIN },
        });
      } else {
        session = await app.inject({
          method: 'POST',
          url: '/import/v1/web-session/signin',
          payload: { email: 'trader@zenlot.test', password: 'right-password' },
          headers: { origin: WEB_ORIGIN },
        });
      }
      const jar = String(session.headers['set-cookie']).split(';')[0];
      const csrf = session.json<{ csrfToken: string }>().csrfToken;
      const web = { cookie: jar, origin: WEB_ORIGIN, 'x-csrf-token': csrf };
      const id = '22222222-2222-4222-8222-222222222222';
      const appOnly: [string, string, object?][] = [
        ['PATCH', `/import/v1/sessions/${id}/review`, { expectedVersion: 3 }],
        ['POST', `/import/v1/sessions/${id}/confirm`, { expectedVersion: 3 }],
        ['POST', `/import/v1/sessions/${id}/cancel`],
        ['GET', `/import/v1/sessions/${id}/items`],
        ['GET', '/import/v1/receipts'],
        ['GET', `/import/v1/receipts/${id}`],
        ['POST', `/import/v1/receipts/${id}/undo-preview`],
        ['POST', `/import/v1/receipts/${id}/undo`, { expectedVersion: 3 }],
      ];
      jest.clearAllMocks();
      for (const [method, url, payload] of appOnly) {
        const res = await app.inject({
          method: method as 'GET',
          url,
          payload,
          headers: { ...web, 'idempotency-key': 'key-app-only' },
        });
        expect([url, res.statusCode]).toEqual([url, 403]);
        expect(res.json()).toMatchObject({ code: 'app_only' });
      }
      expect(imports.review).not.toHaveBeenCalled();
      expect(imports.confirm).not.toHaveBeenCalled();
      expect(imports.cancel).not.toHaveBeenCalled();
      expect(undo.undo).not.toHaveBeenCalled();

      // The app's access token still reaches them.
      for (const [method, url, payload] of appOnly) {
        const res = await app.inject({
          method: method as 'GET',
          url,
          payload,
          headers: {
            accesstoken: 'good-token',
            'idempotency-key': 'key-app-only',
          },
        });
        expect([url, res.statusCode < 300]).toEqual([url, true]);
      }
      expect(imports.review).toHaveBeenCalled();
      expect(imports.confirm).toHaveBeenCalled();
      expect(undo.undo).toHaveBeenCalled();

      // Status for the cookie is the bare minimum; the app sees the full view.
      const status = await app.inject({
        method: 'GET',
        url: `/import/v1/sessions/${id}`,
        headers: web,
      });
      expect(status.json()).toEqual({
        receiptId: 'r1',
        status: 'PREVIEW_READY',
        errorCode: null,
      });
      const full = await app.inject({
        method: 'GET',
        url: `/import/v1/sessions/${id}`,
        headers: { accesstoken: 'good-token' },
      });
      expect(full.json()).toHaveProperty('samples');

      // A cookie upload is recorded as web, whatever the form says.
      const upload = multipart(10, 'app');
      const up = await app.inject({
        method: 'POST',
        url: '/import/v1/sessions',
        payload: upload.payload,
        headers: {
          ...upload.headers,
          ...web,
          'idempotency-key': `key-surface-${way}`,
        },
      });
      expect(up.statusCode).toBe(202);
      expect(imports.createSession).toHaveBeenLastCalledWith(
        user.id,
        expect.objectContaining({ surface: 'web' }),
      );

      // Replaying a key whose report is already read returns the full view
      // from the service; the cookie still gets status alone.
      const parsed = {
        receiptId: 'r1',
        status: 'PREVIEW_READY',
        errorCode: null,
        version: 3,
        report: {
          broker: 'Broker Ltd',
          account: '****1234',
          totals: { pnl: 9 },
        },
        symbols: [{ from: 'EURUSD.m', to: 'EURUSD' }],
        counts: { trades: 42 },
        review: { canConfirm: true },
      };
      const replayUpload = () => multipart(10, 'web');
      imports.createSession.mockResolvedValueOnce(parsed);
      const replayWeb = replayUpload();
      const replayed = await app.inject({
        method: 'POST',
        url: '/import/v1/sessions',
        payload: replayWeb.payload,
        headers: {
          ...replayWeb.headers,
          ...web,
          'idempotency-key': `key-replay-${way}`,
        },
      });
      expect(replayed.json()).toEqual({
        receiptId: 'r1',
        status: 'PREVIEW_READY',
        errorCode: null,
      });
      imports.createSession.mockResolvedValueOnce(parsed);
      const replayApp = replayUpload();
      const appReplay = await app.inject({
        method: 'POST',
        url: '/import/v1/sessions',
        payload: replayApp.payload,
        headers: {
          ...replayApp.headers,
          accesstoken: 'good-token',
          'idempotency-key': `key-replay-${way}`,
        },
      });
      expect(appReplay.json()).toMatchObject({ report: parsed.report });
    },
  );

  it('pauses sign-in for an email after 5 failures from any address', async () => {
    auditRows.length = 0;
    throttle.clear();
    const email = 'trader@zenlot.test';
    for (let i = 0; i < 5; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/import/v1/web-session/signin',
        payload: { email, password: 'wrong-password' },
        headers: { origin: WEB_ORIGIN, 'x-real-ip': `198.51.100.${i + 1}` },
      });
      expect(res.statusCode).toBe(401);
    }
    const locked = await app.inject({
      method: 'POST',
      url: '/import/v1/web-session/signin',
      payload: { email, password: 'right-password' },
      headers: { origin: WEB_ORIGIN, 'x-real-ip': '198.51.100.99' },
    });
    expect(locked.statusCode).toBe(429);
    expect(locked.json()).toMatchObject({ code: 'rate_limited' });
    expect(locked.headers['set-cookie']).toBeUndefined();
    // An unknown email is paused the same way, so the answer reveals nothing.
    for (let i = 0; i < 5; i++) {
      await app.inject({
        method: 'POST',
        url: '/import/v1/web-session/signin',
        payload: { email: 'nobody@zenlot.test', password: 'whatever-1' },
        headers: { origin: WEB_ORIGIN },
      });
    }
    const unknown = await app.inject({
      method: 'POST',
      url: '/import/v1/web-session/signin',
      payload: { email: 'nobody@zenlot.test', password: 'whatever-1' },
      headers: { origin: WEB_ORIGIN },
    });
    expect(unknown.statusCode).toBe(429);
    auditRows.length = 0;
    throttle.clear();
  });

  it('refuses web sign-in while the web uploader is off', async () => {
    const config = app.get<{ webEnabled: boolean }>(IMPORT_CONFIG);
    config.webEnabled = false;
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/import/v1/web-session/signin',
        payload: { email: 'trader@zenlot.test', password: 'right-password' },
        headers: { origin: WEB_ORIGIN },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'import_web_disabled' });
    } finally {
      config.webEnabled = true;
    }
  });
});
