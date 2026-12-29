import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Emailed download link token (SCRUM-101): `<exportId>.<expiresAtMs>.<mac>`.
 * The MAC binds the id to its expiry, so neither can be changed, and the
 * expiry is checked before the database is touched. Holding the link is
 * the only credential, as with the password reset link.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const mac = (secret: string, exportId: string, expiresAtMs: number) =>
  createHmac('sha256', secret)
    .update(`report-export:v1:${exportId}:${expiresAtMs}`)
    .digest('base64url');

export function signExportToken(
  secret: string,
  exportId: string,
  expiresAt: Date,
): string {
  const ms = expiresAt.getTime();
  return `${exportId}.${ms}.${mac(secret, exportId, ms)}`;
}

export type ExportTokenCheck =
  | { ok: true; exportId: string; expiresAt: Date }
  | { ok: false; reason: 'invalid' }
  | { ok: false; reason: 'expired'; exportId: string };

export function verifyExportToken(
  secret: string,
  token: string | undefined,
  now = Date.now(),
): ExportTokenCheck {
  const parts = (token ?? '').split('.');
  if (parts.length !== 3) return { ok: false, reason: 'invalid' };
  const [exportId, rawMs, given] = parts;
  if (!UUID.test(exportId) || !/^\d{1,15}$/.test(rawMs)) {
    return { ok: false, reason: 'invalid' };
  }
  const ms = Number(rawMs);
  const expected = Buffer.from(mac(secret, exportId, ms));
  const actual = Buffer.from(given);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return { ok: false, reason: 'invalid' };
  }
  if (ms <= now) return { ok: false, reason: 'expired', exportId };
  return { ok: true, exportId, expiresAt: new Date(ms) };
}

/**
 * Binds an issued link to the address it was sent to. The download checks
 * it against the account's current email, so a link stops working once the
 * account's email changes.
 */
export function recipientHash(secret: string, email: string): string {
  return createHmac('sha256', secret)
    .update(`report-export:recipient:v1:${email.trim().toLowerCase()}`)
    .digest('base64url');
}
