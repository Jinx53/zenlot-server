// Run after yarn build. Tests production packaging without modifying dist.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { copyFileSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const {
  packagePreflight,
  verifyPackage,
} = require('../native/build-parser-dump-guard.cjs');

test('production package rejects non-Linux builders and wrong CPU', () => {
  assert.throws(
    () => packagePreflight('darwin', 'arm64', 'arm64'),
    /Linux build host/,
  );
  assert.throws(
    () => packagePreflight('win32', 'x64', 'x64'),
    /Linux build host/,
  );
  assert.throws(
    () => packagePreflight('linux', 'x64', 'arm64'),
    /architecture mismatch/,
  );
  assert.throws(
    () => packagePreflight('linux', 'ia32', 'ia32'),
    /Unsupported Linux/,
  );
  assert.doesNotThrow(() => packagePreflight('linux', 'x64', 'x64'));
  assert.doesNotThrow(() => packagePreflight('linux', 'arm64', 'arm64'));
});

test(
  'production package verifies actual compiled Linux addon and rejects missing or corrupt artifacts',
  { skip: process.platform !== 'linux' },
  () => {
    const parser = resolve(__dirname, '../../dist/src/import/parser');
    assert.doesNotThrow(() => verifyPackage(parser));
    const scratch = mkdtempSync(join(tmpdir(), 'mt4-parser-package-'));
    try {
      assert.throws(
        () => verifyPackage(scratch),
        /missing the compiled parser/,
      );
      copyFileSync(
        join(parser, 'parse.child.js'),
        join(scratch, 'parse.child.js'),
      );
      assert.throws(
        () => verifyPackage(scratch),
        /missing the compiled parser/,
      );
      writeFileSync(
        join(scratch, 'parser-dump-guard.node'),
        'not a native addon',
      );
      assert.throws(() => verifyPackage(scratch), /failed to load or verify/);
      copyFileSync(
        join(parser, 'parser-dump-guard.node'),
        join(scratch, 'parser-dump-guard.node'),
      );
      assert.doesNotThrow(() => verifyPackage(scratch));
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  },
);
