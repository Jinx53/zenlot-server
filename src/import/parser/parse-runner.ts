import { Worker } from 'node:worker_threads';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import type { ParserLimits } from './mt4-html.parser';
import { ParseOutcome, parseStatementBytes } from './parse-statement';

export interface RunnerLimits extends ParserLimits {
  timeoutMs: number;
  memoryMb: number;
}

/**
 * Runs the parser in a worker thread with a heap ceiling and a wall-clock
 * deadline. A timeout or out-of-memory ends the worker and reports a code.
 * Under ts-node/jest (no compiled worker file) it parses inline.
 */
export function runParser(
  bytes: Buffer,
  limits: RunnerLimits,
): Promise<ParseOutcome> {
  const workerFile = join(__dirname, 'parse.worker.js');
  const { timeoutMs, memoryMb, ...parserLimits } = limits;
  if (!existsSync(workerFile)) {
    return Promise.resolve(parseStatementBytes(bytes, parserLimits));
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: ParseOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      resolve(outcome);
    };
    // A process-wide --max-old-space-size (e.g. from NODE_OPTIONS) overrides a
    // worker's resourceLimits. Clear it so the ceiling below applies; the main
    // thread's heap was sized at startup and keeps its own limit.
    setFlagsFromString('--max-old-space-size=0');
    const worker = new Worker(workerFile, {
      workerData: { bytes: new Uint8Array(bytes), limits: parserLimits },
      resourceLimits: {
        maxOldGenerationSizeMb: memoryMb,
        maxYoungGenerationSizeMb: Math.max(8, Math.floor(memoryMb / 8)),
        stackSizeMb: 4,
      },
    });
    const timer = setTimeout(
      () => finish({ ok: false, code: 'parse_timeout' }),
      timeoutMs,
    );
    worker.once('message', (outcome: ParseOutcome) => finish(outcome));
    worker.once('error', (error: Error & { code?: string }) =>
      finish({
        ok: false,
        code:
          error.code === 'ERR_WORKER_OUT_OF_MEMORY'
            ? 'parse_memory_limit'
            : 'parse_failed',
      }),
    );
    worker.once('exit', () => finish({ ok: false, code: 'parse_failed' }));
  });
}
