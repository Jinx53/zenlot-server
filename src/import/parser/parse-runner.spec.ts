import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { runParser } from './parse-runner';

jest.mock('node:fs', () => ({
  ...jest.requireActual<typeof import('node:fs')>('node:fs'),
  existsSync: jest.fn(),
}));
jest.mock('node:child_process', () => ({
  ...jest.requireActual<typeof import('node:child_process')>(
    'node:child_process',
  ),
  fork: jest.fn(),
}));

const LIMITS = {
  maxRows: 10,
  maxCellsPerRow: 32,
  maxDepth: 256,
  timeoutMs: 1_000,
  memoryMb: 128,
};
const bytes = Buffer.from('<p>not a report</p>');

// The real child under a real heap limit is covered by
// scripts/qa/mt4-parser-memory.test.cjs, which needs the compiled build.
describe('runParser', () => {
  const forkMock = jest.mocked(fork);
  let child: EventEmitter & { kill: jest.Mock; send: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(existsSync).mockReturnValue(true);
    child = Object.assign(new EventEmitter(), {
      kill: jest.fn(),
      send: jest.fn(),
    });
    forkMock.mockReturnValue(child as unknown as ChildProcess);
  });

  it('starts a child with its own heap limit and none of the API environment', async () => {
    const outcome = runParser(bytes, LIMITS);
    expect(child.send).not.toHaveBeenCalled();
    child.emit('message', 'parser_ready');
    expect(child.send).toHaveBeenCalledWith(
      expect.objectContaining({ bytes }),
      expect.any(Function),
    );
    child.emit('message', { ok: false, code: 'unsupported_layout' });

    await expect(outcome).resolves.toEqual({
      ok: false,
      code: 'unsupported_layout',
    });
    const options = forkMock.mock.calls[0][2];
    expect(options?.execArgv).toContain('--max-old-space-size=128');
    expect(options?.env).toEqual({});
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it.each([
    [null, 'SIGABRT', 'parse_memory_limit'],
    [null, 'SIGKILL', 'parse_memory_limit'],
    [134, null, 'parse_memory_limit'],
    [1, null, 'parse_failed'],
    [null, 'SIGSEGV', 'parse_failed'],
  ])(
    'reports exit code %s / signal %s as %s',
    async (code, signal, expected) => {
      const outcome = runParser(bytes, LIMITS);
      child.emit('message', 'parser_ready');
      child.emit('exit', code, signal);
      await expect(outcome).resolves.toEqual({ ok: false, code: expected });
    },
  );

  it('never sends report bytes if the child exits before guard readiness', async () => {
    const outcome = runParser(bytes, LIMITS);
    child.emit('exit', 1, null);
    await expect(outcome).resolves.toEqual({
      ok: false,
      code: 'parser_unavailable',
    });
    expect(child.send).not.toHaveBeenCalled();
  });

  it('reports an abort during startup as a failure and never sends bytes', async () => {
    const outcome = runParser(bytes, LIMITS);
    child.emit('exit', null, 'SIGABRT');
    await expect(outcome).resolves.toEqual({
      ok: false,
      code: 'parser_unavailable',
    });
    expect(child.send).not.toHaveBeenCalled();
  });

  it('rejects an unexpected startup message without sending bytes', async () => {
    const outcome = runParser(bytes, LIMITS);
    child.emit('message', { ok: true });
    await expect(outcome).resolves.toEqual({
      ok: false,
      code: 'parser_unavailable',
    });
    expect(child.send).not.toHaveBeenCalled();
  });

  it('reports a child that cannot start', async () => {
    const outcome = runParser(bytes, LIMITS);
    child.emit('error', new Error('spawn failed'));
    await expect(outcome).resolves.toEqual({
      ok: false,
      code: 'parser_unavailable',
    });
  });

  it('classifies startup deadline as unavailable', async () => {
    await expect(
      runParser(bytes, { ...LIMITS, timeoutMs: 5 }),
    ).resolves.toEqual({ ok: false, code: 'parser_unavailable' });
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    child.emit('message', 'parser_ready');
    expect(child.send).not.toHaveBeenCalled();
  });

  it('fails closed if the deployed parser child is missing', async () => {
    const oldNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      jest.mocked(existsSync).mockReturnValue(false);
      await expect(runParser(bytes, LIMITS)).resolves.toEqual({
        ok: false,
        code: 'parser_unavailable',
      });
      expect(forkMock).not.toHaveBeenCalled();
    } finally {
      if (oldNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = oldNodeEnv;
    }
  });

  it('handles synchronous fork failure without leaking an exception', async () => {
    forkMock.mockImplementationOnce(() => {
      throw new Error('fork failed');
    });
    await expect(runParser(bytes, LIMITS)).resolves.toEqual({
      ok: false,
      code: 'parser_unavailable',
    });
  });

  it('preserves timeout once the child is ready', async () => {
    const outcome = runParser(bytes, { ...LIMITS, timeoutMs: 5 });
    child.emit('message', 'parser_ready');
    await expect(outcome).resolves.toEqual({
      ok: false,
      code: 'parse_timeout',
    });
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('settles if sending throws or killing a departed child throws', async () => {
    child.send.mockImplementationOnce(() => {
      throw new Error('send failed');
    });
    child.kill.mockImplementationOnce(() => {
      throw new Error('child exited');
    });
    const outcome = runParser(bytes, LIMITS);
    child.emit('message', 'parser_ready');
    await expect(outcome).resolves.toEqual({ ok: false, code: 'parse_failed' });
  });

  it('parses inline when there is no compiled child', async () => {
    jest.mocked(existsSync).mockReturnValue(false);
    await expect(runParser(bytes, LIMITS)).resolves.toEqual({
      ok: false,
      code: 'unsupported_layout',
    });
    expect(forkMock).not.toHaveBeenCalled();
  });
});
