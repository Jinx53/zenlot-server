import { HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AuditService } from '../../audit/audit.service';
import type { PrismaService } from '../../prisma/prisma.service';
import type { UserService } from '../../user/user.service';
import type { ImportConfig } from '../import.config';
import { ImportError } from '../import.constants';
import { ImportWebSessionService } from './web-session.service';

const ORIGIN = 'https://zenlot.test';

interface Session {
  id: string;
  userId: string;
  csrfHash: string;
  expiresAt: Date;
  revokedAt: Date | null;
}
const user = {
  id: '11111111-1111-4111-8111-111111111111',
  authVersion: 5,
  deletedAt: null,
};

function setup(overrides: Partial<ImportConfig> = {}) {
  const config = {
    enabled: true,
    webEnabled: true,
    webOrigins: [ORIGIN],
    ...overrides,
  } as ImportConfig;
  // In-memory stand-ins for the two tables the service writes.
  const sessions = new Map<string, Session>();
  const auditRows: { action: string; resourceId?: string; createdAt: Date }[] =
    [];
  const prisma = {
    user: { findUnique: jest.fn().mockResolvedValue(user) },
    importWebSession: {
      create: jest.fn(({ data }: { data: Omit<Session, 'revokedAt'> }) => {
        sessions.set(data.id, { ...data, revokedAt: null });
        return Promise.resolve(sessions.get(data.id));
      }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      findUnique: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(sessions.get(where.id) ?? null),
      ),
      updateMany: jest.fn(
        ({
          where,
          data,
        }: {
          where: { csrfHash: string };
          data: { revokedAt: Date };
        }) => {
          let count = 0;
          for (const row of sessions.values()) {
            if (row.csrfHash === where.csrfHash && !row.revokedAt) {
              row.revokedAt = data.revokedAt;
              count++;
            }
          }
          return Promise.resolve({ count });
        },
      ),
    },
    auditLog: {
      count: jest.fn(
        ({
          where,
        }: {
          where: {
            action: string;
            resourceId: string;
            createdAt: { gt: Date };
          };
        }) =>
          Promise.resolve(
            auditRows.filter(
              (r) =>
                r.action === where.action &&
                r.resourceId === where.resourceId &&
                r.createdAt > where.createdAt.gt,
            ).length,
          ),
      ),
    },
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
      auditRows.push({ ...row, createdAt: new Date() });
      return Promise.resolve(undefined);
    }),
  };
  const service = new ImportWebSessionService(
    prisma as unknown as PrismaService,
    new ConfigService({ JWT_SECRET: 'unit-only-secret' }),
    config,
    users as unknown as UserService,
    audit as unknown as AuditService,
  );
  return { service, users, audit, prisma, sessions, auditRows };
}

async function codeOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ImportError);
    const e = error as ImportError;
    return { status: e.getStatus(), ...(e.getResponse() as object) };
  }
  throw new Error('expected an ImportError');
}

describe('ImportWebSessionService.signIn (SCRUM-103)', () => {
  const meta = { origin: ORIGIN, ip: '203.0.113.9', userAgent: 'jest' };

  it('opens an import-only session without touching the app session', async () => {
    const { service, audit } = setup();
    const session = await service.signIn(
      'trader@zenlot.test',
      'right-password',
      meta,
    );
    expect(session.csrf).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(session.expiresInSeconds).toBe(1800);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'IMPORT_WEB_SIGNIN_SUCCESS',
        userId: user.id,
        ipAddress: meta.ip,
      }),
    );
    // The cookie token verifies for reads, and for writes only with its CSRF
    // token from an allowed origin; the user's authVersion is unchanged.
    expect(
      await service.verify(session.token, { method: 'GET' }),
    ).toMatchObject({ id: user.id });
    expect(
      await service.verify(session.token, {
        method: 'POST',
        origin: ORIGIN,
        csrf: session.csrf,
      }),
    ).toMatchObject({ id: user.id });
    expect(
      await service.verify(session.token, { method: 'POST', origin: ORIGIN }),
    ).toBeNull();
    expect(user.authVersion).toBe(5);
  });

  it('refuses a wrong password, audits it and never records the password', async () => {
    const { service, audit } = setup();
    expect(
      await codeOf(
        service.signIn('trader@zenlot.test', 'wrong-password', meta),
      ),
    ).toMatchObject({
      status: HttpStatus.UNAUTHORIZED,
      code: 'invalid_credentials',
    });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'IMPORT_WEB_SIGNIN_FAILED',
        userId: user.id,
        changes: { reason: 'invalid_credentials' },
      }),
    );
    expect(JSON.stringify(audit.log.mock.calls)).not.toContain(
      'wrong-password',
    );
  });

  it('refuses an unknown email the same way', async () => {
    const { service, audit } = setup();
    expect(
      await codeOf(service.signIn('nobody@zenlot.test', 'whatever-1', meta)),
    ).toMatchObject({ code: 'invalid_credentials' });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'IMPORT_WEB_SIGNIN_FAILED',
        userId: undefined,
      }),
    );
  });

  it('checks the origin before the password', async () => {
    const { service, users } = setup();
    expect(
      await codeOf(
        service.signIn('trader@zenlot.test', 'right-password', {
          ...meta,
          origin: 'https://evil.test',
        }),
      ),
    ).toMatchObject({
      status: HttpStatus.FORBIDDEN,
      code: 'origin_not_allowed',
    });
    expect(users.validateUser).not.toHaveBeenCalled();
  });

  it.each([{ webEnabled: false }, { enabled: false }])(
    'is refused while the web uploader is off (%o)',
    async (flags) => {
      const { service, users } = setup(flags);
      expect(
        await codeOf(
          service.signIn('trader@zenlot.test', 'right-password', meta),
        ),
      ).toMatchObject({
        status: HttpStatus.FORBIDDEN,
        code: 'import_web_disabled',
      });
      expect(users.validateUser).not.toHaveBeenCalled();
    },
  );
});

describe('ImportWebSessionService throttle (SCRUM-103)', () => {
  const meta = { origin: ORIGIN, ip: '203.0.113.9' };

  it('pauses an email after 5 failures from any address, without checking the password', async () => {
    const { service, users } = setup();
    for (let i = 0; i < 5; i++) {
      expect(
        await codeOf(
          service.signIn('Trader@Zenlot.test ', 'wrong-password', {
            ...meta,
            ip: `198.51.100.${i}`,
          }),
        ),
      ).toMatchObject({ code: 'invalid_credentials' });
    }
    users.validateUser.mockClear();
    expect(
      await codeOf(
        service.signIn('trader@zenlot.test', 'right-password', meta),
      ),
    ).toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
      code: 'rate_limited',
    });
    expect(users.validateUser).not.toHaveBeenCalled();
  });

  it('pauses an unknown email the same way and leaves other emails alone', async () => {
    const { service } = setup();
    for (let i = 0; i < 5; i++) {
      await codeOf(service.signIn('nobody@zenlot.test', 'whatever-1', meta));
    }
    expect(
      await codeOf(service.signIn('nobody@zenlot.test', 'whatever-1', meta)),
    ).toMatchObject({ code: 'rate_limited' });
    await expect(
      service.signIn('trader@zenlot.test', 'right-password', meta),
    ).resolves.toMatchObject({ expiresInSeconds: 1800 });
  });

  it('never stores the email itself as the audit key', async () => {
    const { service, auditRows } = setup();
    await codeOf(service.signIn('trader@zenlot.test', 'wrong-password', meta));
    expect(auditRows[0].resourceId).toMatch(/^web-signin:[0-9a-f]{64}$/);
    expect(JSON.stringify(auditRows)).not.toContain('trader@zenlot.test');
  });
});

describe('ImportWebSessionService.signOut (SCRUM-103)', () => {
  const meta = { origin: ORIGIN };
  const write = (csrf: string) => ({ method: 'POST', origin: ORIGIN, csrf });

  it('revokes only the session that owns the CSRF token, server-side', async () => {
    const { service } = setup();
    const a = await service.signIn(
      'trader@zenlot.test',
      'right-password',
      meta,
    );
    const b = await service.signIn(
      'trader@zenlot.test',
      'right-password',
      meta,
    );
    expect(await service.signOut(a.csrf)).toEqual({ signedOut: true });
    // A replay of the signed-out token is refused, for reads and writes.
    expect(await service.verify(a.token, { method: 'GET' })).toBeNull();
    expect(await service.verify(a.token, write(a.csrf))).toBeNull();
    // The newer tab's session is untouched.
    expect(await service.verify(b.token, write(b.csrf))).toMatchObject({
      id: user.id,
    });
  });

  it('works whichever order the two tabs finish in', async () => {
    const { service } = setup();
    const a = await service.signIn(
      'trader@zenlot.test',
      'right-password',
      meta,
    );
    const b = await service.signIn(
      'trader@zenlot.test',
      'right-password',
      meta,
    );
    await Promise.all([service.signOut(b.csrf), service.signOut(a.csrf)]);
    expect(await service.verify(a.token, { method: 'GET' })).toBeNull();
    expect(await service.verify(b.token, { method: 'GET' })).toBeNull();
  });

  it('is idempotent and needs the CSRF token', async () => {
    const { service } = setup();
    const a = await service.signIn(
      'trader@zenlot.test',
      'right-password',
      meta,
    );
    await service.signOut(a.csrf);
    expect(await service.signOut(a.csrf)).toEqual({ signedOut: true });
    expect(await service.signOut('x'.repeat(32))).toEqual({ signedOut: true });
    expect(await codeOf(service.signOut(undefined))).toMatchObject({
      status: HttpStatus.BAD_REQUEST,
      code: 'csrf_required',
    });
  });

  it('refuses a token whose session row is gone, expired or for another user', async () => {
    const { service, sessions } = setup();
    const a = await service.signIn(
      'trader@zenlot.test',
      'right-password',
      meta,
    );
    const [row] = [...sessions.values()];
    row.expiresAt = new Date(Date.now() - 1000);
    expect(await service.verify(a.token, { method: 'GET' })).toBeNull();
    row.expiresAt = new Date(Date.now() + 60_000);
    row.userId = '22222222-2222-4222-8222-222222222222';
    expect(await service.verify(a.token, { method: 'GET' })).toBeNull();
    sessions.clear();
    expect(await service.verify(a.token, { method: 'GET' })).toBeNull();
  });
});
