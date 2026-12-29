import { isIP } from 'node:net';

interface ClientRequest {
  headers: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string };
  raw?: { socket?: { remoteAddress?: string } };
}

/**
 * The caller's address for the web uploader's sign-in limits and audit rows
 * (SCRUM-103). `req.ip` follows the whole X-Forwarded-For chain under
 * `trustProxy: true`, and its leftmost entry is whatever the client sent, so
 * it can't key a password limit. Instead this reads one header that the
 * reverse proxy overwrites with the address it saw: production Nginx sets
 * `X-Real-IP $remote_addr`, and the staging Caddyfile sets the same. Set
 * IMPORT_CLIENT_IP_HEADER to another proxy-owned header (for example
 * `cf-connecting-ip` when only Cloudflare can reach the origin), or to
 * `socket` to use the TCP peer alone. A missing or malformed value falls back
 * to the TCP peer.
 */
export function importClientIp(
  req: ClientRequest,
  header: string = process.env.IMPORT_CLIENT_IP_HEADER?.trim() || 'x-real-ip',
): string {
  if (header.toLowerCase() !== 'socket') {
    const raw = req.headers[header.toLowerCase()];
    // A repeated header is ambiguous (one copy may be the client's), so only
    // a single value counts.
    const value = typeof raw === 'string' ? raw.trim() : undefined;
    if (value && isIP(value)) return value;
  }
  return (
    req.socket?.remoteAddress ?? req.raw?.socket?.remoteAddress ?? 'unknown'
  );
}
