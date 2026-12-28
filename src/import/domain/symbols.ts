import { CURRENCY_CODES } from './currency-codes';

/**
 * Broker symbol → Zenlot instrument (PRD §6.4, TRD §7). Only exact canonical
 * symbols and unambiguous separator/case variants resolve automatically
 * (eurusd, EURUSD, EUR/USD → EURUSD). A broker suffix or prefix around a
 * valid pair is only a proposal the trader must confirm; anything else is
 * held. A trade is never silently turned into another instrument.
 */
export type SymbolResolution =
  | { kind: 'resolved'; instrument: string }
  | { kind: 'proposed'; instrument: string }
  | { kind: 'unsupported' };

const isPair = (six: string): boolean =>
  six.length === 6 &&
  CURRENCY_CODES.has(six.slice(0, 3)) &&
  CURRENCY_CODES.has(six.slice(3)) &&
  six.slice(0, 3) !== six.slice(3);

export function resolveSymbol(
  raw: string,
  confirmed: Record<string, string> = {},
): SymbolResolution {
  const original = raw.trim();
  const mapped = confirmed[original];
  if (mapped && isPair(mapped)) return { kind: 'resolved', instrument: mapped };
  const separated = /^([a-z]{3})[\s/_-]?([a-z]{3})$/i.exec(original);
  if (separated) {
    const candidate = `${separated[1]}${separated[2]}`.toUpperCase();
    if (isPair(candidate)) return { kind: 'resolved', instrument: candidate };
  }
  const letters = original.toUpperCase().replace(/[^A-Z]/g, '');
  const found = new Set<string>();
  for (let i = 0; i + 6 <= letters.length; i++) {
    const six = letters.slice(i, i + 6);
    if (isPair(six)) found.add(six);
  }
  if (found.size === 1 && letters.length <= 12) {
    return { kind: 'proposed', instrument: [...found][0] };
  }
  return { kind: 'unsupported' };
}
