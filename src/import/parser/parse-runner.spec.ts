import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { setFlagsFromString } from 'node:v8';
import { Worker } from 'node:worker_threads';
import { runParser } from './parse-runner';

jest.mock('node:fs', () => ({
  ...jest.requireActual<typeof import('node:fs')>('node:fs'),
  existsSync: jest.fn(),
}));
jest.mock('node:v8', () => ({
  ...jest.requireActual<typeof import('node:v8')>('node:v8'),
  setFlagsFromString: jest.fn(),
}));
jest.mock('node:worker_threads', () => ({
  ...jest.requireActual<typeof import('node:worker_threads')>(
    'node:worker_threads',
  ),
  Worker: jest.fn(),
}));

const LIMITS = {
  maxRows: 10,
  maxCellsPerRow: 32,
  maxDepth: 256,
  timeoutMs: 1_000,
  memoryMb: 128,
};
const bytes = Buffer.from('<p>not a report</p>');

// The real worker under a real heap limit is covered by
// scripts/qa/mt4-parser-memory.test.cjs, which needs the compiled build.
describe('runParser', () => {
  const setFlags = jest.mocked(setFlagsFromString);
  const WorkerMock = jest.mocked(Worker);
  let worker: EventEmitter & { terminate: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(existsSync).mockReturnValue(true);
    worker = Object.assign(new EventEmitter(), { terminate: jest.fn() });
    WorkerMock.mockImplementation(() => worker as unknown as Worker);
  });

  it('clears the process-wide heap flag before starting the limited worker', async () => {
    const outcome = runParser(bytes, LIMITS);
    worker.emit('message', { ok: false, code: 'unsupported_layout' });

    await expect(outcome).resolves.toEqual({
      ok: false,
      code: 'unsupported_layout',
    });
    expect(setFlags).toHaveBeenCalledWith('--max-old-space-size=0');
    expect(setFlags.mock.invocationCallOrder[0]).toBeLessThan(
      WorkerMock.mock.invocationCallOrder[0],
    );
    expect(WorkerMock.mock.calls[0][1]?.resourceLimits).toMatchObject({
      maxOldGenerationSizeMb: 128,
      maxYoungGenerationSizeMb: 16,
    });
    expect(worker.terminate).toHaveBeenCalled();
  });

  it.each([
    ['ERR_WORKER_OUT_OF_MEMORY', 'parse_memory_limit'],
    ['ERR_OTHER', 'parse_failed'],
  ])('reports worker error %s as %s', async (code, expected) => {
    const outcome = runParser(bytes, LIMITS);
    worker.emit('error', Object.assign(new Error('worker'), { code }));
    await expect(outcome).resolves.toEqual({ ok: false, code: expected });
  });

  it('terminates the worker at the deadline', async () => {
    await expect(
      runParser(bytes, { ...LIMITS, timeoutMs: 5 }),
    ).resolves.toEqual({ ok: false, code: 'parse_timeout' });
    expect(worker.terminate).toHaveBeenCalled();
  });

  it('parses inline when there is no compiled worker', async () => {
    jest.mocked(existsSync).mockReturnValue(false);
    await expect(runParser(bytes, LIMITS)).resolves.toEqual({
      ok: false,
      code: 'unsupported_layout',
    });
    expect(WorkerMock).not.toHaveBeenCalled();
  });
});
