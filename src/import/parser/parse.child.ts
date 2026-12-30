import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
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

// RLIMIT_CORE=0 alone does not stop Linux piped crash collectors. Set
// PR_SET_DUMPABLE inside the final Node process (exec resets dumpability).
// Do not receive reports at all if the Linux guard is missing or fails.
if (process.platform === 'linux') {
  try {
    const load = createRequire(__filename);
    const guard: unknown = load('./parser-dump-guard.node');
    if (
      !guard ||
      typeof guard !== 'object' ||
      !('protected' in guard) ||
      guard.protected !== true
    ) {
      process.exit(1);
    }
  } catch {
    process.exit(1);
  }
}

process.once(
  'message',
  ({ bytes, limits }: { bytes: Uint8Array; limits: ParserLimits }) => {
    process.send?.(parseStatementBytes(bytes, limits));
  },
);

// The parent sends the report only after this signal.
process.send?.('parser_ready');
