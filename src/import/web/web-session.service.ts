import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { AuditService } from '../../audit/audit.service';
import { PrismaService } from '../../prisma/prisma.service';
import { UserService } from '../../user/user.service';
import { IMPORT_CONFIG } from '../import-pipeline.service';
import type { ImportConfig } from '../import.config';
import { ImportError } from '../import.constants';

export const IMPORT_SESSION_COOKIE = 'zl_import';
const CODE_TTL_MS = 60_000;
const SESSION_TTL_S = 30 * 60;
/** Failed web sign-ins per email (any IP) before a 15-minute pause. */
export const WEB_SIGNIN_MAX_FAILURES = 5;
const WEB_SIGNIN_WINDOW_MS = 15 * 60_000;
const SIGNIN_FAILED = 'IMPORT_WEB_SIGNIN_FAILED';

interface ImportSessionClaims {
  sub: string;
  av: number;
  csrf: string;
  /** importWebSession.id: the server-side record that sign-out revokes. */
  sid: string;
  purpose: 'import_web';
}

const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');

/** Audit key for sign-in attempts on one email, known account or not. */
const signInKey = (email: string) =>
  `web-signin:${sha256(email.trim().toLowerCase())}`;

/**
 * Web uploader sign-in (TRD §10). The app asks for a 60-second single-use
 * code and opens the uploader with it in the URL fragment; the page trades it
 * once for a short HttpOnly cookie that only the /import/v1 routes accept.
 * No access, refresh or session token ever appears in a URL.
 */
@Injectable()
export class ImportWebSessionService {
  private readonly jwt = new JwtService({});
  private readonly secret: string | null;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
    @Inject(IMPORT_CONFIG) private readonly importConfig: ImportConfig,
    private readonly users: UserService,
    private readonly audit: AuditService,
  ) {
    const base = config.get<string>('JWT_SECRET');
    // A purpose-bound key: an import session can't pass as an access token.
    this.secret = base
      ? createHmac('sha256', base)
          .update('zenlot-import-web-session')
          .digest('hex')
      : null;
  }

  private assertEnabled() {
    if (
      !this.importConfig.enabled ||
      !this.importConfig.webEnabled ||
      !this.secret
    ) {
      throw new ImportError(HttpStatus.FORBIDDEN, 'import_web_disabled');
    }
  }

  isAllowedOrigin(origin: string | undefined): boolean {
    return !!origin && this.importConfig.webOrigins.includes(origin);
  }

  async createCode(userId: string, authVersion: number) {
    this.assertEnabled();
    const code = randomBytes(24).toString('base64url');
    const expiresAt = new Date(Date.now() + CODE_TTL_MS);
    await this.prisma.importWebCode.create({
      data: { codeHash: sha256(code), userId, authVersion, expiresAt },
    });
    await this.prisma.importWebCode.deleteMany({
      where: { expiresAt: { lt: new Date(Date.now() - 3_600_000) } },
    });
    return { code, expiresAt };
  }

  /** Atomically consumes a code; a replayed or expired code is refused. */
  async exchange(code: string, origin: string | undefined) {
    this.assertEnabled();
    if (!this.isAllowedOrigin(origin))
      throw new ImportError(HttpStatus.FORBIDDEN, 'origin_not_allowed');
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(code))
      throw new ImportError(HttpStatus.UNAUTHORIZED, 'invalid_code');
    const codeHash = sha256(code);
    const now = new Date();
    const { count } = await this.prisma.importWebCode.updateMany({
      where: { codeHash, consumedAt: null, expiresAt: { gt: now } },
      data: { consumedAt: now },
    });
    if (count !== 1)
      throw new ImportError(HttpStatus.UNAUTHORIZED, 'invalid_code');
    const row = await this.prisma.importWebCode.findUniqueOrThrow({
      where: { codeHash },
    });
    const user = await this.prisma.user.findUnique({
      where: { id: row.userId },
    });
    if (!user || user.deletedAt || user.authVersion !== row.authVersion) {
      throw new ImportError(HttpStatus.UNAUTHORIZED, 'invalid_code');
    }
    return this.issue(user.id, user.authVersion);
  }

  /**
   * Direct visit to the web uploader (SCRUM-103): email and password open an
   * import-only cookie session. Unlike /auth/signin this issues no access or
   * refresh token and leaves authVersion alone, so the trader's phone stays
   * signed in; signing out revokes only this import session.
   */
  async signIn(
    email: string,
    password: string,
    meta: { origin?: string; ip?: string; userAgent?: string },
  ) {
    this.assertEnabled();
    if (!this.isAllowedOrigin(meta.origin))
      throw new ImportError(HttpStatus.FORBIDDEN, 'origin_not_allowed');
    // Per-email throttle across every IP and instance, counted from the
    // audit log, so rotating addresses can't keep guessing one password. It
    // applies the same way to unknown emails, so it reveals nothing.
    const key = signInKey(email);
    const recentFailures = await this.prisma.auditLog.count({
      where: {
        action: SIGNIN_FAILED,
        resourceId: key,
        createdAt: { gt: new Date(Date.now() - WEB_SIGNIN_WINDOW_MS) },
      },
    });
    if (recentFailures >= WEB_SIGNIN_MAX_FAILURES) {
      throw new ImportError(HttpStatus.TOO_MANY_REQUESTS, 'rate_limited', {
        retryAfterSeconds: WEB_SIGNIN_WINDOW_MS / 1000,
      });
    }
    const user = await this.users.validateUser(email, password);
    if (!user) {
      const known = await this.users.findByEmail(email);
      await this.audit.log({
        userId: known?.id,
        action: SIGNIN_FAILED,
        resource: 'import',
        resourceId: key,
        changes: { reason: 'invalid_credentials' },
        ipAddress: meta.ip,
        userAgent: meta.userAgent,
      });
      throw new ImportError(HttpStatus.UNAUTHORIZED, 'invalid_credentials');
    }
    const session = await this.issue(user.id, user.authVersion);
    await this.audit.log({
      userId: user.id,
      action: 'IMPORT_WEB_SIGNIN_SUCCESS',
      resource: 'import',
      resourceId: key,
      ipAddress: meta.ip,
      userAgent: meta.userAgent,
    });
    return session;
  }

  private async issue(userId: string, authVersion: number) {
    const csrf = randomBytes(24).toString('base64url');
    const sid = randomUUID();
    await this.prisma.importWebSession.create({
      data: {
        id: sid,
        userId,
        csrfHash: sha256(csrf),
        expiresAt: new Date(Date.now() + SESSION_TTL_S * 1000),
      },
    });
    await this.prisma.importWebSession.deleteMany({
      where: { expiresAt: { lt: new Date(Date.now() - 3_600_000) } },
    });
    const claims: ImportSessionClaims = {
      sub: userId,
      av: authVersion,
      csrf,
      sid,
      purpose: 'import_web',
    };
    const token = await this.jwt.signAsync(claims, {
      secret: this.secret!,
      expiresIn: SESSION_TTL_S,
    });
    return { token, csrf, expiresInSeconds: SESSION_TTL_S };
  }

  cookie(token: string | null): string {
    const parts = [
      `${IMPORT_SESSION_COOKIE}=${token ?? ''}`,
      'Path=/import/v1',
      'HttpOnly',
      'Secure',
      'SameSite=Strict',
      `Max-Age=${token ? SESSION_TTL_S : 0}`,
    ];
    return parts.join('; ');
  }

  /**
   * Sign-out (SCRUM-103): revokes the session named by the page's CSRF token,
   * server-side. The browser's cookie is left alone on purpose: by the time the
   * answer arrives it may hold a newer tab's session, and a revoked token is
   * refused anyway (and expires within the session TTL). A replay of the
   * revoked token is refused too.
   */
  async signOut(csrf: string | undefined): Promise<{ signedOut: true }> {
    if (!csrf) throw new ImportError(HttpStatus.BAD_REQUEST, 'csrf_required');
    await this.prisma.importWebSession.updateMany({
      where: { csrfHash: sha256(csrf), revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return { signedOut: true };
  }

  /** Verifies the cookie session; mutations also need the CSRF token and an allowed Origin. */
  async verify(
    token: string,
    opts: { method: string; csrf?: string; origin?: string },
  ) {
    if (!this.importConfig.webEnabled || !this.secret) return null;
    let claims: ImportSessionClaims;
    try {
      claims = await this.jwt.verifyAsync<ImportSessionClaims>(token, {
        secret: this.secret,
      });
    } catch {
      return null;
    }
    if (claims.purpose !== 'import_web' || !claims.sid) return null;
    if (!['GET', 'HEAD'].includes(opts.method.toUpperCase())) {
      if (!this.isAllowedOrigin(opts.origin) || !opts.csrf) return null;
      const a = Buffer.from(opts.csrf);
      const b = Buffer.from(claims.csrf);
      if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    }
    const session = await this.prisma.importWebSession.findUnique({
      where: { id: claims.sid },
    });
    if (
      !session ||
      session.userId !== claims.sub ||
      session.revokedAt ||
      session.expiresAt <= new Date()
    ) {
      return null;
    }
    const user = await this.prisma.user.findUnique({
      where: { id: claims.sub },
    });
    if (!user || user.deletedAt || user.authVersion !== claims.av) return null;
    return { ...user, password: undefined, isAuthenticated: true };
  }
}
