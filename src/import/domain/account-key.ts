import { createHmac } from 'node:crypto';

/**
 * Broker-account identity without storing the account number (TRD §5.1).
 * A plain hash of a short account number is guessable, so the identity is an
 * HMAC with a server secret over the canonical platform/broker/account.
 */
export function accountKeyHmac(
  secret: string,
  version: number,
  identity: { platform: string; company: string | null; accountNumber: string },
): string {
  const canonical = [
    `v${version}`,
    identity.platform.toLowerCase(),
    (identity.company ?? '').trim().toLowerCase().replace(/\s+/g, ' '),
    identity.accountNumber.trim(),
  ].join('|');
  return createHmac('sha256', secret).update(canonical).digest('hex');
}

/** Shown in the UI and kept on the receipt, e.g. ••••5678. */
export const maskAccount = (accountNumber: string): string =>
  `••••${accountNumber.slice(-4)}`;
