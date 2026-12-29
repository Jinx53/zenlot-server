import { writeFileSync } from 'node:fs';
import { parseStatementBytes } from './parse-statement';
import type { ParserLimits } from './mt4-html.parser';

// Isolated parser process: its heap limit is set on its own command line and
// the parent enforces the deadline, so a hostile report can't take down the
// API. It stays idle after replying until the parent kills it (or goes away).
try {
  // If the container runs out of memory, the kernel should pick this process
  // over the API. Linux only; raising the score needs no privileges.
  writeFileSync('/proc/self/oom_score_adj', '1000');
} catch {
  // Not available here; the heap limit still applies.
}

process.once(
  'message',
  ({ bytes, limits }: { bytes: Uint8Array; limits: ParserLimits }) => {
    process.send?.(parseStatementBytes(bytes, limits));
  },
);
