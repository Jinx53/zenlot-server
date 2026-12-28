import { decodeStatement, sniffUnsupportedSignature } from './decode';
import {
  Mt4ParseError,
  Mt4ParseResult,
  ParserLimits,
  parseMt4Statement,
} from './mt4-html.parser';

export type ParseOutcome =
  | { ok: true; result: Mt4ParseResult }
  | { ok: false; code: string };

/** Bytes → classified report, or a stable error code. Pure and synchronous. */
export function parseStatementBytes(
  bytes: Uint8Array,
  limits: ParserLimits,
): ParseOutcome {
  const signature = sniffUnsupportedSignature(bytes);
  if (signature) return { ok: false, code: 'unsupported_format' };
  let text: string;
  try {
    text = decodeStatement(bytes);
  } catch {
    return { ok: false, code: 'unsupported_encoding' };
  }
  try {
    return { ok: true, result: parseMt4Statement(text, limits) };
  } catch (error) {
    if (error instanceof Mt4ParseError) return { ok: false, code: error.code };
    return { ok: false, code: 'parse_failed' };
  }
}
