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

/** Money columns are Decimal(18, 2): under 10^16 with at most two decimals. */
const MONEY_LIMIT = new Decimal('1e16');
/** Prices and sizes are stored as floats; MT4 never reports one this large. */
const PRICE_LIMIT = new Decimal('1e9');

/** True when a money value can be stored exactly in a Decimal(18, 2) column. */
export const fitsMoney = (value: string): boolean => {
  const d = new Decimal(value);
  return d.abs().lt(MONEY_LIMIT) && d.decimalPlaces() <= 2;
};

/** True when a price or size is within the range a float column keeps exactly enough. */
export const fitsPrice = (value: string): boolean =>
  new Decimal(value).abs().lt(PRICE_LIMIT);
