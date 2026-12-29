/**
 * Deterministic text decoding for uploaded statements (TRD §6). A byte-order
 * mark wins; otherwise a declared charset from the allowlist is used; anything
 * else must be valid UTF-8. Unknown or undecodable encodings are rejected so a
 * report is never half-read.
 */
const DECLARED_ALLOWLIST: Record<string, string> = {
  'utf-8': 'utf-8',
  utf8: 'utf-8',
  'windows-1252': 'windows-1252',
  'iso-8859-1': 'windows-1252',
  latin1: 'windows-1252',
  'us-ascii': 'utf-8',
  'utf-16': 'utf-16le',
  'utf-16le': 'utf-16le',
};

export class UnsupportedEncodingError extends Error {
  readonly code = 'unsupported_encoding';
}

export function decodeStatement(bytes: Uint8Array): string {
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    return strictDecode('utf-8', bytes.subarray(3));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return strictDecode('utf-16le', bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return strictDecode('utf-16be', bytes.subarray(2));
  }
  // A charset can only be declared in ASCII-compatible bytes near the top.
  const head = Buffer.from(bytes.subarray(0, 2048)).toString('latin1');
  const declared = /<meta[^>]+charset\s*=\s*["']?\s*([a-z0-9_-]+)/i.exec(
    head,
  )?.[1];
  if (declared) {
    const encoding = DECLARED_ALLOWLIST[declared.toLowerCase()];
    if (!encoding) throw new UnsupportedEncodingError(declared);
    return strictDecode(encoding, bytes);
  }
  return strictDecode('utf-8', bytes);
}

function strictDecode(encoding: string, bytes: Uint8Array): string {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    throw new UnsupportedEncodingError(encoding);
  }
}

/** File signatures that are never a Phase 1 report, whatever the extension. */
export function sniffUnsupportedSignature(bytes: Uint8Array): string | null {
  const ascii = Buffer.from(bytes.subarray(0, 8)).toString('latin1');
  if (ascii.startsWith('PK\u0003\u0004')) return 'zip_or_office';
  if (ascii.startsWith('%PDF')) return 'pdf';
  if (
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0
  ) {
    return 'legacy_office';
  }
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return 'gzip';
  return null;
}
