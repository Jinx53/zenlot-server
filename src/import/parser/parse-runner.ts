import { fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ParserLimits } from './mt4-html.parser';
import { ParseOutcome, parseStatementBytes } from './parse-statement';

export interface RunnerLimits extends ParserLimits {
  timeoutMs: number;
  memoryMb: number;
}

/**
 * Runs the parser in a child process with a heap ceiling and a wall-clock
 * deadline. A timeout or out-of-memory ends the child and reports a code.
 * A worker thread can't be used: a process-wide --max-old-space-size (staging
 * sets one in NODE_OPTIONS) overrides a worker's resourceLimits.
 * Under ts-node/jest (no compiled child file) it parses inline.
 */
export function runParser(
  bytes: Buffer,
  limits: RunnerLimits,
): Promise<ParseOutcome> {
  const childFile = join(__dirname, 'parse.child.js');
  const { timeoutMs, memoryMb, ...parserLimits } = limits;
  if (!existsSync(childFile)) {
    return Promise.resolve(parseStatementBytes(bytes, parserLimits));
  }
  return new Promise((resolve) => {
    let settled = false;
    const child = fork(childFile, [], {
      // Explicit flags and an empty environment: nothing is inherited from the
      // API process, neither its NODE_OPTIONS nor its secrets.
      execArgv: [`--max-old-space-size=${memoryMb}`, '--max-semi-space-size=8'],
      env: {},
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const finish = (outcome: ParseOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      resolve(outcome);
    };
    const timer = setTimeout(
      () => finish({ ok: false, code: 'parse_timeout' }),
      timeoutMs,
    );
    child.once('message', (outcome) => finish(outcome as ParseOutcome));
    child.on('error', () => finish({ ok: false, code: 'parse_failed' }));
    // V8 aborts when the heap limit is reached; the kernel's out-of-memory
    // killer sends SIGKILL. Our own kill only happens once already settled.
    child.once('exit', (code, signal) =>
      finish({
        ok: false,
        code:
          signal === 'SIGABRT' || signal === 'SIGKILL' || code === 134
            ? 'parse_memory_limit'
            : 'parse_failed',
      }),
    );
    // A failed send means the child is gone; 'exit' or 'error' reports it.
    child.send({ bytes, limits: parserLimits }, () => undefined);
  });
}
