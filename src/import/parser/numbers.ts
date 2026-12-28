import { Prisma } from '../../../prisma/generated/prisma/client';

const Decimal = Prisma.Decimal;
export type DecimalValue = InstanceType<typeof Decimal>;

/**
 * Parses an MT4-formatted number into a canonical decimal string. MT4 groups
 * thousands with spaces ("1 234.56") and always uses "." for decimals.
 * Returns null for anything that isn't a finite plain decimal.
 */
export function parseReportDecimal(raw: string): string | null {
  const cleaned = raw.replace(/[\s\u00a0\u202f]/g, '');
  if (!/^[-+]?\d+(\.\d+)?$/.test(cleaned)) return null;
  const value = new Decimal(cleaned);
  return value.isFinite() ? value.toFixed() : null;
}

export const toDecimal = (value: string | number): DecimalValue =>
  new Decimal(value);

/** Sum of canonical decimal strings, exact. */
export function sumDecimals(values: Iterable<string>): string {
  let total = new Decimal(0);
  for (const value of values) total = total.plus(value);
  return total.toFixed();
}

/** Canonical form for hashing and comparison ("1.10" and "1.1" match). */
export const canonicalDecimal = (value: string): string =>
  new Decimal(value).toFixed();
