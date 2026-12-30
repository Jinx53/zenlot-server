// Generate a Nest source asset; Nest copies it beside the compiled parser.
// Keeping it outside dist preserves it when Nest rebuilds or watches.
const { existsSync, realpathSync, rmSync } = require('node:fs');
const { join, dirname, resolve } = require('node:path');
const { spawnSync } = require('node:child_process');

const sourceOutput = resolve(
  __dirname,
  '../../src/import/parser/parser-dump-guard.node',
);
const packageParserDir = resolve(__dirname, '../../dist/src/import/parser');

function packagePreflight(
  platform = process.platform,
  arch = process.arch,
  expectedArch = process.env.PARSER_PACKAGE_TARGET_ARCH,
) {
  if (platform !== 'linux') {
    throw new Error(
      'Production packages require a Linux build host. Build on the target Linux architecture; Mac/Windows development builds cannot be shipped.',
    );
  }
  if (!['x64', 'arm64'].includes(arch)) {
    throw new Error(
      'Unsupported Linux production package architecture: ' + arch,
    );
  }
  if (expectedArch !== undefined && expectedArch !== arch) {
    throw new Error(
      'Production package architecture mismatch: expected ' +
        expectedArch +
        ', builder is ' +
        arch,
    );
  }
}

function verifyPackage(parserDir = packageParserDir) {
  packagePreflight();
  const childFile = join(parserDir, 'parse.child.js');
  const guard = join(parserDir, 'parser-dump-guard.node');
  if (!existsSync(childFile) || !existsSync(guard)) {
    throw new Error(
      'Production package is missing the compiled parser child or crash-dump guard',
    );
  }
  // Loading the addon changes the calling process's dumpability. Verify in
  // a separate process with no inherited application environment or secrets.
  const verified = spawnSync(
    process.execPath,
    [
      '-e',
      'if (require(process.argv[1]).protected !== true) process.exit(1)',
      guard,
    ],
    { env: {}, timeout: 10_000, stdio: 'ignore' },
  );
  if (verified.error || verified.status !== 0) {
    throw new Error(
      'Production package crash-dump guard failed to load or verify on this Linux architecture',
    );
  }
}

function buildGuard() {
  const output = sourceOutput;
  rmSync(output, { force: true });
  if (process.platform !== 'linux') {
    console.warn(
      'Linux parser crash-dump guard unavailable on this development platform; do not ship this build.',
    );
    return;
  }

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
}

if (require.main === module) {
  switch (process.argv[2]) {
    case '--package-preflight':
      packagePreflight();
      break;
    case '--verify-package':
      verifyPackage();
      break;
    case undefined:
      buildGuard();
      break;
    default:
      throw new Error('Unknown parser guard build mode');
  }
}

module.exports = { packagePreflight, verifyPackage };
