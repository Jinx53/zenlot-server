import { fork, type ChildProcess } from 'node:child_process';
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
 * Under source-only ts-node/jest it parses inline; a missing compiled child
 * in a deployed build fails closed.
 */
export function runParser(
  bytes: Buffer,
  limits: RunnerLimits,
): Promise<ParseOutcome> {
  const childFile = join(__dirname, 'parse.child.js');
  const { timeoutMs, memoryMb, ...parserLimits } = limits;
  if (!existsSync(childFile)) {
    if (
      __filename.endsWith('.js') ||
      process.env.NODE_ENV === 'production' ||
      process.env.NODE_ENV === 'prod'
    ) {
      return Promise.resolve({ ok: false, code: 'parser_unavailable' });
    }
    return Promise.resolve(parseStatementBytes(bytes, parserLimits));
  }
  return new Promise((resolve) => {
    let settled = false;
    let ready = false;
    let child: ChildProcess;
    try {
      child = fork(childFile, [], {
        // Explicit flags and an empty environment: nothing is inherited from the
        // API process, neither its NODE_OPTIONS nor its secrets.
        execArgv: [
          `--max-old-space-size=${memoryMb}`,
          '--max-semi-space-size=8',
        ],
        env: {},
        serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
    } catch {
      resolve({ ok: false, code: 'parser_unavailable' });
      return;
    }
    const failure = () => (ready ? 'parse_failed' : 'parser_unavailable');
    const finish = (outcome: ParseOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // A dying child can disappear before kill; never leave the caller pending.
      try {
        child.kill('SIGKILL');
      } catch {
        // No further messages can be accepted once settled.
      }
      resolve(outcome);
    };
    const timer = setTimeout(
      () =>
        finish({
          ok: false,
          code: ready ? 'parse_timeout' : 'parser_unavailable',
        }),
      timeoutMs,
    );
    child.on('message', (message) => {
      if (settled) return;
      if (!ready) {
        // The child must have installed its crash-dump guard before any
        // private report bytes enter its address space.
        if (message !== 'parser_ready') {
          finish({ ok: false, code: 'parser_unavailable' });
          return;
        }
        ready = true;
        try {
          child.send({ bytes, limits: parserLimits }, (error) => {
            if (error) finish({ ok: false, code: 'parse_failed' });
          });
        } catch {
          finish({ ok: false, code: 'parse_failed' });
        }
        return;
      }
      finish(message as ParseOutcome);
    });
    child.on('error', () => finish({ ok: false, code: failure() }));
    // V8 aborts when the heap limit is reached; the kernel's out-of-memory
    // killer sends SIGKILL. Our own kill only happens once already settled.
    child.once('exit', (code, signal) =>
      finish({
        ok: false,
        code:
          ready &&
          (signal === 'SIGABRT' || signal === 'SIGKILL' || code === 134)
            ? 'parse_memory_limit'
            : failure(),
      }),
    );
  });
}
