import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { ImportError } from '../import.constants';
import {
  IMPORT_SESSION_COOKIE,
  ImportWebSessionService,
} from './web-session.service';

interface ImportRequest {
  user?: unknown;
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
  constructor(private readonly webSessions: ImportWebSessionService) {}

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
        req.user = user;
        return true;
      }
    }
    throw new ImportError(HttpStatus.UNAUTHORIZED, 'not_signed_in');
  }
}
