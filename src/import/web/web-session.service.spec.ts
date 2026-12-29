import { HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AuditService } from '../../audit/audit.service';
import type { PrismaService } from '../../prisma/prisma.service';
import type { UserService } from '../../user/user.service';
import type { ImportConfig } from '../import.config';
import { ImportError } from '../import.constants';
import { ImportWebSessionService } from './web-session.service';

const ORIGIN = 'https://zenlot.test';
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
  const prisma = {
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
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const service = new ImportWebSessionService(
    prisma as unknown as PrismaService,
    new ConfigService({ JWT_SECRET: 'unit-only-secret' }),
    config,
    users as unknown as UserService,
    audit as unknown as AuditService,
  );
  return { service, users, audit, prisma };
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

describe('ImportWebSessionService.signOut (SCRUM-103)', () => {
  const meta = { origin: ORIGIN };

  it('clears the cookie only for the session that owns the CSRF token', async () => {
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
    expect(await service.signOut(a.token, a.csrf)).toEqual({
      clearCookie: true,
      signedOut: true,
    });
    expect(await service.signOut(b.token, a.csrf)).toEqual({
      clearCookie: false,
      signedOut: true,
    });
  });

  it('clears an unreadable cookie and needs the CSRF token', async () => {
    const { service } = setup();
    expect(await service.signOut('not-a-jwt', 'x'.repeat(32))).toEqual({
      clearCookie: true,
      signedOut: true,
    });
    expect(await service.signOut(null, 'x'.repeat(32))).toEqual({
      clearCookie: false,
      signedOut: true,
    });
    expect(await codeOf(service.signOut('t', undefined))).toMatchObject({
      status: HttpStatus.BAD_REQUEST,
      code: 'csrf_required',
    });
  });
});
