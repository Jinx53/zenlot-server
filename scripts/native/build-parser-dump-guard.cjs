// Generate a Nest source asset; Nest copies it beside the compiled parser.
// Keeping it outside dist preserves it when Nest rebuilds or watches.
const { existsSync, realpathSync, rmSync } = require('node:fs');
const { join, dirname, resolve } = require('node:path');
const { spawnSync } = require('node:child_process');

const output = resolve(
  __dirname,
  '../../src/import/parser/parser-dump-guard.node',
);
rmSync(output, { force: true });
if (process.platform !== 'linux') process.exit(0);

const source = join(__dirname, 'parser-dump-guard.c');
const include = [
  process.env.NODE_INCLUDE_DIR,
  join(dirname(realpathSync(process.execPath)), '../include/node'),
  '/usr/include/node',
  '/usr/local/include/node',
].find((dir) => dir && existsSync(join(dir, 'node_api.h')));

if (!include) {
  throw new Error(
    'Node development headers are required for the Linux parser crash-dump guard',
  );
}
const built = spawnSync(
  process.env.CC || 'cc',
  [
    '-std=c11',
    '-O2',
    '-Wall',
    '-Wextra',
    '-Werror',
    '-fPIC',
    '-shared',
    '-I',
    include,
    source,
    '-o',
    output,
  ],
  { stdio: 'inherit' },
);
if (built.error || built.status !== 0) {
  rmSync(output, { force: true });
  throw new Error('Failed to build the Linux parser crash-dump guard', {
    cause: built.error,
  });
}
