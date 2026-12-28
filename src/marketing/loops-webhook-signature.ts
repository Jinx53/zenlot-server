import { createHmac, timingSafeEqual } from 'node:crypto';
import { IncomingHttpHeaders } from 'node:http';
import { BadRequestException, UnauthorizedException } from '@nestjs/common';

const MAX_BODY_BYTES = 32 * 1024;
const TOLERANCE_SECONDS = 300;

export interface SignedWebhook {
  id: string;
  payload: unknown;
}

/** Standard Loops webhook signature over the exact raw bytes. No body/secret
 * is logged; header rotation supports multiple v1 signatures.
 */
export function verifyLoopsWebhook(
  headers: IncomingHttpHeaders,
  raw: Buffer | undefined,
  key: Buffer,
  now = Math.floor(Date.now() / 1000),
): SignedWebhook {
  if (!raw || raw.length === 0 || raw.length > MAX_BODY_BYTES)
    throw new BadRequestException('Invalid webhook body');
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  const signatures = headers['webhook-signature'];
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    id.length > 200 ||
    typeof timestamp !== 'string' ||
    !/^\d{1,15}$/.test(timestamp) ||
    typeof signatures !== 'string' ||
    signatures.length > 4096 ||
    Math.abs(now - Number(timestamp)) > TOLERANCE_SECONDS
  )
    throw new UnauthorizedException('Invalid webhook signature');
  const expected = createHmac('sha256', key)
    .update(`${id}.${timestamp}.`)
    .update(raw)
    .digest();
  const matches = signatures.split(/\s+/).some((entry) => {
    const [version, signature, ...extra] = entry.split(',');
    if (
      version !== 'v1' ||
      !signature ||
      extra.length ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(signature)
    )
      return false;
    const candidate = Buffer.from(signature, 'base64');
    return (
      candidate.length === expected.length &&
      timingSafeEqual(candidate, expected)
    );
  });
  if (!matches) throw new UnauthorizedException('Invalid webhook signature');
  try {
    return { id, payload: JSON.parse(raw.toString('utf8')) as unknown };
  } catch {
    throw new BadRequestException('Invalid webhook body');
  }
}
