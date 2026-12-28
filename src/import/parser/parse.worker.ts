import { parentPort, workerData } from 'node:worker_threads';
import { parseStatementBytes } from './parse-statement';
import type { ParserLimits } from './mt4-html.parser';

// Isolated parser thread: bounded heap (resourceLimits) and a hard deadline
// enforced by the parent, so a hostile report can't stall the API process.
const { bytes, limits } = workerData as {
  bytes: Uint8Array;
  limits: ParserLimits;
};
parentPort?.postMessage(parseStatementBytes(bytes, limits));
