// Run after building the backend, so this exercises the actual compiled
// child process and its production heap limit rather than Jest's inline path.
const assert = require('node:assert/strict');
const { fork, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');

const parserDir = join(__dirname, '../../dist/src/import/parser');
assert.ok(
  existsSync(join(parserDir, 'parse.child.js')),
  'Build the backend before running the MT4 memory regression',
);
const { runParser } = require(join(parserDir, 'parse-runner.js'));

const LIMITS = {
  maxRows: 10_000,
  maxCellsPerRow: 32,
  maxDepth: 256,
  timeoutMs: 60_000,
  memoryMb: 128,
};
const MAX_BYTES = 10 * 1024 * 1024;
const headings = [
  'Ticket',
  'Open Time',
  'Type',
  'Size',
  'Item',
  'Price',
  'S / L',
  'T / P',
  'Close Time',
  'Price',
  'Commission',
  'Taxes',
  'Swap',
  'Profit',
];
const cells = (values) =>
  values.map((value) => '<td>' + value + '</td>').join('');
const trade = (i) =>
  '<tr title="to #' +
  (10000001 + i) +
  '"><td title="[tp]">' +
  (10000000 + i) +
  '</td>' +
  cells([
    '2026.11.01 09:00:00',
    i % 2 ? 'sell' : 'buy',
    '0.10',
    'eurusd',
    '1.10000',
    '1.09000',
    '1.11000',
    '2026.11.01 10:00:00',
    '1.10500',
    '-0.25',
    '0.00',
    '-0.05',
    '12.30',
  ]) +
  '</tr>';
const statement = (rows, count) =>
  '<html><body><div align="center"><div style="font:20pt">Synthetic Broker</div><table>' +
  '<tr><td>Account: 12345678</td><td>Currency: USD</td></tr>' +
  '<tr><td>Closed Transactions:</td></tr><tr>' +
  cells(headings) +
  '</tr>' +
  rows +
  '<tr><td>Summary:</td></tr><tr><td>Closed Trade P/L:</td><td>' +
  (count * 12.3).toFixed(2) +
  '</td></tr></table></div></body></html>';

function exactly10MiB(html, pattern, attribute) {
  const matches = html.match(pattern);
  assert.ok(matches?.length);
  const overhead = attribute('').length;
  const perMatch =
    Math.floor((MAX_BYTES - Buffer.byteLength(html)) / matches.length) -
    overhead;
  assert.ok(perMatch >= 0);
  let expanded = html.replace(
    pattern,
    (tag) => tag + attribute('x'.repeat(perMatch)),
  );
  const remaining = MAX_BYTES - Buffer.byteLength(expanded);
  // The remainder is distributed across existing padding attributes, not
  // one enormous comment or token. Every byte is ordinary ASCII metadata.
  let n = remaining;
  expanded = expanded.replace(/data-padding="|title="padding:/g, (prefix) =>
    n-- > 0 ? prefix + 'x' : prefix,
  );
  assert.equal(Buffer.byteLength(expanded), MAX_BYTES);
  return Buffer.from(expanded);
}

test(
  '9,005 closed trades: ordinary and exact 10 MiB verbose HTML are identical at 128 MB',
  { timeout: 90_000 },
  async () => {
    const plain = statement(
      Array.from({ length: 9005 }, (_, i) => trade(i)).join(''),
      9005,
    );
    const expected = await runParser(Buffer.from(plain), LIMITS);
    assert.equal(
      expected.ok,
      true,
      JSON.stringify(expected.ok ? null : expected),
    );
    assert.equal(expected.result.closedTrades.length, 9005);
    assert.equal(expected.result.totals.closedTradeProfit, '110761.5');
    assert.equal(expected.result.closedTrades[0].partialClose, true);
    assert.equal(expected.result.closedTrades[0].exitReason, 'tp');
    const verbose = exactly10MiB(
      plain,
      /<td\b/g,
      (padding) => ' data-padding="' + padding + '"',
    );
    const actual = await runParser(verbose, LIMITS);
    assert.equal(actual.ok, true, JSON.stringify(actual.ok ? null : actual));
    assert.deepEqual(actual, expected);
  },
);

test(
  'mixed rows: metadata-heavy cancelled orders fit at exactly 10 MiB',
  { timeout: 90_000 },
  async () => {
    const closed = Array.from({ length: 5 }, (_, i) => trade(i)).join('');
    const cancelled = Array.from(
      { length: 6000 },
      (_, i) =>
        '<tr class="cancelled"><td>' +
        (20000000 + i) +
        '</td>' +
        '<td>2026.11.01 09:00</td><td>buy limit</td></tr>',
    ).join('');
    const plain = statement(closed + cancelled, 5);
    const expected = await runParser(Buffer.from(plain), LIMITS);
    assert.equal(expected.ok, true);
    assert.equal(expected.result.closedTrades.length, 5);
    assert.equal(expected.result.ignored.cancelledOrders, 6000);
    const verbose = exactly10MiB(
      plain,
      /<tr class="cancelled"/g,
      (padding) => ' title="padding:' + padding + '"',
    );
    const actual = await runParser(verbose, LIMITS);
    assert.equal(actual.ok, true, JSON.stringify(actual.ok ? null : actual));
    assert.deepEqual(actual, expected);
  },
);

test(
  'bounded parser rejects row, column and depth excess without partial results',
  { timeout: 90_000 },
  async () => {
    const cases = [
      [statement('<tr><td>x</td></tr>'.repeat(10001), 0), 'too_many_rows'],
      [
        statement('<tr>' + '<td>x</td>'.repeat(33) + '</tr>', 0),
        'too_many_columns',
      ],
      [
        statement(
          '<tr><td>' +
            '<div>'.repeat(300) +
            'x' +
            '</div>'.repeat(300) +
            '</td></tr>',
          0,
        ),
        'document_too_deep',
      ],
    ];
    for (const [html, code] of cases) {
      assert.deepEqual(await runParser(Buffer.from(html), LIMITS), {
        ok: false,
        code,
      });
    }
  },
);

test('a child that cannot become ready before its deadline is unavailable', async () => {
  assert.deepEqual(
    await runParser(Buffer.from(statement(trade(0), 1)), {
      ...LIMITS,
      timeoutMs: 1,
    }),
    { ok: false, code: 'parser_unavailable' },
  );
});

test(
  'a protected real child stalled after report transfer starts times out and is reaped',
  { skip: process.platform !== 'linux', timeout: 30_000 },
  async (t) => {
    const childProcess = require('node:child_process');
    const report = Buffer.from(
      statement(
        Array.from({ length: 9005 }, (_, i) => trade(i)).join(''),
        9005,
      ),
    );
    let child;
    let exited;
    let ready = false;
    let protectedLimits = false;
    let sent = false;
    let stopped = false;
    const intercept = t.mock.method(childProcess, 'fork', (...args) => {
      child = fork(...args);
      exited = once(child, 'exit');
      // Observe the actual compiled child's guard-verified readiness before
      // the runner handles it. No production protocol or timer is replaced.
      child.prependListener('message', (message) => {
        if (message === 'parser_ready') {
          ready = true;
          protectedLimits = /^Max core file size\s+0\s+0\s+bytes/m.test(
            readFileSync(`/proc/${child.pid}/limits`, 'utf8'),
          );
        }
      });
      const send = child.send.bind(child);
      child.send = (message, ...sendArgs) => {
        // Start the real IPC transfer, then deliberately stall that child.
        // The deadline is generous for startup, not a timing race against
        // how fast a particular CI machine parses a large report.
        const accepted = send(message, ...sendArgs);
        sent = ready && message.bytes === report;
        stopped = child.kill('SIGSTOP');
        return accepted;
      };
      return child;
    });
    try {
      assert.deepEqual(
        await runParser(report, { ...LIMITS, timeoutMs: 10_000 }),
        { ok: false, code: 'parse_timeout' },
      );
      assert.equal(ready, true);
      assert.equal(protectedLimits, true);
      assert.equal(sent, true);
      assert.equal(stopped, true);
      assert.deepEqual(await exited, [null, 'SIGKILL']);
    } finally {
      // Always restore the test interception and reap the synthetic child,
      // even if an assertion fails while it is stopped.
      intercept.mock.restore();
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      if (exited) await exited;
    }
    // Recovery uses an unmodified fork and real parser.
    const next = await runParser(Buffer.from(statement(trade(0), 1)), LIMITS);
    assert.equal(next.ok, true);
  },
);

test(
  'staging NODE_OPTIONS: parser keeps its own ceiling and the API process is untouched',
  { timeout: 90_000 },
  () => {
    // The hostile report needs more than 128 MB but fits in 320 MB, the
    // staging process limit.
    const script = `
      const v8 = require('node:v8');
      const { Worker } = require('node:worker_threads');
      const { runParser } = require(${JSON.stringify(join(parserDir, 'parse-runner.js'))});
      const limits = ${JSON.stringify(LIMITS)};
      const mainLimit = () => v8.getHeapStatistics().heap_size_limit;
      const workerLimit = () =>
        new Promise((resolve, reject) => {
          const worker = new Worker(
            "require('node:worker_threads').parentPort.postMessage(require('node:v8').getHeapStatistics().heap_size_limit)",
            { eval: true },
          );
          worker.once('message', resolve);
          worker.once('error', reject);
        });
      const account = '<table><tr><td>Account: 12345678</td><td>Currency: USD</td></tr></table>';
      (async () => {
        const before = [mainLimit(), await workerLimit()];
        const hostile = await runParser(
          Buffer.from(account + '<i></i>'.repeat(1_000_000)),
          limits,
        );
        const next = await runParser(Buffer.from(account), limits);
        const after = [mainLimit(), await workerLimit()];
        console.log(JSON.stringify({ hostile, next, before, after }));
      })();`;
    const child = spawnSync(process.execPath, ['-e', script], {
      env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=320' },
      encoding: 'utf8',
    });
    assert.equal(child.status, 0, child.stderr);
    const { hostile, next, before, after } = JSON.parse(child.stdout);
    assert.deepEqual(hostile, { ok: false, code: 'parse_memory_limit' });
    assert.deepEqual(next, { ok: false, code: 'unsupported_layout' });
    assert.deepEqual(after, before);
  },
);

test(
  'Linux parser installs the crash-dump guard before receiving report bytes',
  {
    skip: process.platform !== 'linux',
    timeout: 90_000,
  },
  async () => {
    const childFile = join(parserDir, 'parse.child.js');
    assert.ok(existsSync(join(parserDir, 'parser-dump-guard.node')));
    const child = fork(childFile, [], {
      execArgv: ['--max-old-space-size=128', '--max-semi-space-size=8'],
      env: {},
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const exit = once(child, 'exit');
    try {
      // Race the exit so an absent or failed guard fails the test immediately.
      const startup = await Promise.race([
        once(child, 'message').then(([message]) => message),
        exit.then(([code, signal]) => ({ code, signal })),
      ]);
      assert.equal(startup, 'parser_ready');

      // PR_GET_DUMPABLE=0 is verified by the native addon itself, before
      // emitting readiness. Also verify both actual process resource limits.
      const limits = readFileSync(`/proc/${child.pid}/limits`, 'utf8');
      assert.match(limits, /^Max core file size\s+0\s+0\s+bytes/m);

      // Exercise the real SIGABRT path, not just a mocked outcome.
      const hostile = Buffer.from(
        '<table><tr><td>Account: 12345678</td><td>Currency: USD</td></tr></table>' +
          '<i></i>'.repeat(1_000_000),
      );
      child.send({ bytes: hostile, limits: LIMITS });
      assert.deepEqual(await exit, [null, 'SIGABRT']);

      // The API-like parent survives; the next child can parse a valid report.
      const next = await runParser(Buffer.from(statement(trade(0), 1)), LIMITS);
      assert.equal(next.ok, true);
    } finally {
      child.kill('SIGKILL');
    }
  },
);

test(
  'Linux parser exits without readiness when the guard is absent',
  {
    skip: process.platform !== 'linux',
    timeout: 10_000,
  },
  async () => {
    // Copy only the parser's compiled source directory into a disposable
    // sibling, so require paths and dependencies are valid but the addon is absent.
    const missing = mkdtempSync(join(parserDir, 'missing-guard-'));
    try {
      // Link the parse-statement dependency to its correct directory by writing
      // a small module forwarding to the real compiled code. No report is sent.
      copyFileSync(
        join(parserDir, 'parse.child.js'),
        join(missing, 'parse.child.js'),
      );
      // Other static imports are only node built-ins, plus parse-statement.
      require('node:fs').writeFileSync(
        join(missing, 'parse-statement.js'),
        "module.exports = require('../parse-statement.js');",
      );
      copyFileSync(
        join(parserDir, 'parse-runner.js'),
        join(missing, 'parse-runner.js'),
      );
      const { runParser: runWithoutGuard } = require(
        join(missing, 'parse-runner.js'),
      );
      assert.deepEqual(
        await runWithoutGuard(Buffer.from(statement(trade(0), 1)), LIMITS),
        {
          ok: false,
          code: 'parser_unavailable',
        },
      );
      const child = fork(join(missing, 'parse.child.js'), [], {
        env: {},
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      let received = false;
      child.on('message', () => {
        received = true;
      });
      try {
        assert.deepEqual(await once(child, 'exit'), [1, null]);
        assert.equal(received, false);
      } finally {
        child.kill('SIGKILL');
      }
    } finally {
      rmSync(missing, { recursive: true, force: true });
    }
  },
);
