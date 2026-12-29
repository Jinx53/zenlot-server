import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  createHash,
  createHmac,
  randomBytes,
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

interface ImportSessionClaims {
  sub: string;
  av: number;
  csrf: string;
  purpose: 'import_web';
}

const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');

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
   * signed in; signing out clears only this cookie.
   */
  async signIn(
    email: string,
    password: string,
    meta: { origin?: string; ip?: string; userAgent?: string },
  ) {
    this.assertEnabled();
    if (!this.isAllowedOrigin(meta.origin))
      throw new ImportError(HttpStatus.FORBIDDEN, 'origin_not_allowed');
    const user = await this.users.validateUser(email, password);
    if (!user) {
      const known = await this.users.findByEmail(email);
      await this.audit.log({
        userId: known?.id,
        action: 'IMPORT_WEB_SIGNIN_FAILED',
        resource: 'import',
        resourceId: known?.id,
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
      resourceId: user.id,
      ipAddress: meta.ip,
      userAgent: meta.userAgent,
    });
    return session;
  }

  private async issue(userId: string, authVersion: number) {
    const csrf = randomBytes(24).toString('base64url');
    const claims: ImportSessionClaims = {
      sub: userId,
      av: authVersion,
      csrf,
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
   * Sign-out scoped to the caller's own session (SCRUM-103): the cookie is
   * cleared only when the CSRF token the page holds belongs to it, so an old
   * tab can't end the session a newer tab opened in the same browser. A cookie
   * that is unreadable (bad signature or garbage) is cleared too. When the
   * cookie belongs to another session, the caller's own session is already
   * gone (its token was replaced), so it is reported signed out.
   */
  async signOut(
    token: string | null,
    csrf: string | undefined,
  ): Promise<{ clearCookie: boolean; signedOut: true }> {
    if (!csrf) throw new ImportError(HttpStatus.BAD_REQUEST, 'csrf_required');
    if (!token || !this.secret)
      return { clearCookie: !!token, signedOut: true };
    let claims: ImportSessionClaims;
    try {
      // An expired session still names its own CSRF token.
      claims = await this.jwt.verifyAsync<ImportSessionClaims>(token, {
        secret: this.secret,
        ignoreExpiration: true,
      });
    } catch {
      return { clearCookie: true, signedOut: true };
    }
    const a = Buffer.from(csrf);
    const b = Buffer.from(String(claims.csrf ?? ''));
    const mine = a.length === b.length && timingSafeEqual(a, b);
    return { clearCookie: mine, signedOut: true };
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
    if (claims.purpose !== 'import_web') return null;
    if (!['GET', 'HEAD'].includes(opts.method.toUpperCase())) {
      if (!this.isAllowedOrigin(opts.origin) || !opts.csrf) return null;
      const a = Buffer.from(opts.csrf);
      const b = Buffer.from(claims.csrf);
      if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    }
    const user = await this.prisma.user.findUnique({
      where: { id: claims.sub },
    });
    if (!user || user.deletedAt || user.authVersion !== claims.av) return null;
    return { ...user, password: undefined, isAuthenticated: true };
  }
}
