import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ImportError } from '../import.constants';
import {
  IMPORT_SESSION_COOKIE,
  ImportWebSessionService,
} from './web-session.service';

export const IMPORT_WEB_ALLOWED = 'importWebAllowed';
/**
 * Marks the few /import/v1 routes the web uploader's cookie may call: the
 * upload, its status and the capabilities (SCRUM-103). Review, confirm, undo,
 * item lists and receipts stay app-only, because they change or show the
 * trader's history and the browser session is not the app's sign-in.
 */
export const ImportWebAllowed = () => SetMetadata(IMPORT_WEB_ALLOWED, true);

interface ImportRequest {
  user?: unknown;
  /** Set when the caller is the web uploader's cookie session. */
  importWeb?: boolean;
  method: string;
  headers: Record<string, string | string[] | undefined>;
}

const header = (req: ImportRequest, name: string): string | undefined => {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
};

export function readCookie(
  raw: string | undefined,
  name: string,
): string | null {
  for (const part of (raw ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=') || null;
  }
  return null;
}

/**
 * /import/v1 accepts either the app's existing accessToken header (already
 * verified by the global AuthGuard) or the web uploader's import-only cookie.
 */
@Injectable()
export class ImportAuthGuard implements CanActivate {
  constructor(
    private readonly webSessions: ImportWebSessionService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<ImportRequest>();
    if (req.user) return true;
    const token = readCookie(header(req, 'cookie'), IMPORT_SESSION_COOKIE);
    if (token) {
      const user = await this.webSessions.verify(token, {
        method: req.method,
        csrf: header(req, 'x-csrf-token'),
        origin: header(req, 'origin'),
      });
      if (user) {
        const allowed = this.reflector.getAllAndOverride<boolean>(
          IMPORT_WEB_ALLOWED,
          [context.getHandler(), context.getClass()],
        );
        if (!allowed) {
          throw new ImportError(HttpStatus.FORBIDDEN, 'app_only');
        }
        req.user = user;
        req.importWeb = true;
        return true;
      }
    }
    throw new ImportError(HttpStatus.UNAUTHORIZED, 'not_signed_in');
  }
}
