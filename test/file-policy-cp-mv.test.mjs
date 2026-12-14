// `cp` and `mv` operands must be classified by position (including bare source
// filenames and `-t` / `--target-directory`), not by whether an operand contains `/`.

import test from 'node:test';
import assert from 'node:assert/strict';

import { evaluateCallFileViolations, extractCommandTargets, parseFilePolicy } from '../src/file-policy.mjs';

test('cp and mv classify bare sources and -t/--target-directory accurately', () => {
  assert.deepEqual(
    extractCommandTargets('cp a.txt app/x.txt').map((t) => [t.path, t.operation]),
    [['a.txt', 'read'], ['app/x.txt', 'write']],
  );
  assert.deepEqual(
    extractCommandTargets('mv a.txt vendor/x.txt').map((t) => [t.path, t.operation]),
    [['a.txt', 'delete'], ['vendor/x.txt', 'write']],
  );
  assert.deepEqual(
    extractCommandTargets('cp -t app/x src/a src/b').map((t) => [t.path, t.operation]),
    [['src/a', 'read'], ['src/b', 'read'], ['app/x', 'write']],
  );
  assert.deepEqual(
    extractCommandTargets('mv --target-directory=app/x src/a').map((t) => [t.path, t.operation]),
    [['src/a', 'delete'], ['app/x', 'write']],
  );
  assert.deepEqual(
    extractCommandTargets('cp -T src/a app/x').map((t) => [t.path, t.operation]),
    [['src/a', 'read'], ['app/x', 'write']],
  );
});

test('write-scoped app/** deny catches cp/mv bare source and -t targets without false delete on mv dest', () => {
  const writeAppDeny = parseFilePolicy(`
version: 1
use_defaults: false
rules:
  - pattern: "app/**"
    action: deny
    operations: [write]
`);
  const vendorDeleteDeny = parseFilePolicy(`
version: 1
use_defaults: false
rules:
  - pattern: "vendor/**"
    action: deny
    operations: [delete]
`);

  const cpBare = evaluateCallFileViolations({ command: 'cp a.txt app/x.txt', filePolicy: writeAppDeny, workspaceRoot: '/work' });
  assert.equal(cpBare.length, 1);
  assert.equal(cpBare[0].operation, 'write');
  assert.equal(cpBare[0].path, '/work/app/x.txt');

  const cpFlagT = evaluateCallFileViolations({ command: 'cp -t app/x src/a', filePolicy: writeAppDeny, workspaceRoot: '/work' });
  assert.equal(cpFlagT.length, 1);
  assert.equal(cpFlagT[0].operation, 'write');
  assert.equal(cpFlagT[0].path, '/work/app/x');

  const mvVendor = evaluateCallFileViolations({ command: 'mv a.txt vendor/x.txt', filePolicy: vendorDeleteDeny, workspaceRoot: '/work' });
  assert.equal(mvVendor.length, 0);
});

test('cp and mv treat ., .., and trailing-slash directories as destination so prior operands stay sources', () => {
  assert.deepEqual(
    extractCommandTargets('mv old.txt config/prod.yaml .').map((t) => [t.path, t.operation]),
    [['old.txt', 'delete'], ['config/prod.yaml', 'delete']],
  );
  assert.deepEqual(
    extractCommandTargets('cp notes.txt config/secret.yaml .').map((t) => [t.path, t.operation]),
    [['notes.txt', 'read'], ['config/secret.yaml', 'read']],
  );
  assert.deepEqual(
    extractCommandTargets('mv old.txt config/prod.yaml ..').map((t) => [t.path, t.operation]),
    [['old.txt', 'delete'], ['config/prod.yaml', 'delete']],
  );
  assert.deepEqual(
    extractCommandTargets('cp notes.txt config/secret.yaml dir/').map((t) => [t.path, t.operation]),
    [['notes.txt', 'read'], ['config/secret.yaml', 'read'], ['dir/', 'write']],
  );

  const configDeleteDeny = parseFilePolicy(`
version: 1
use_defaults: false
rules:
  - pattern: "config/**"
    action: deny
    operations: [delete]
`);
  const configReadDeny = parseFilePolicy(`
version: 1
use_defaults: false
rules:
  - pattern: "config/**"
    action: deny
    operations: [read]
`);

  const mvViolations = evaluateCallFileViolations({
    command: 'mv old.txt config/prod.yaml .',
    filePolicy: configDeleteDeny,
    workspaceRoot: '/work',
  });
  assert.equal(mvViolations.length, 1);
  assert.equal(mvViolations[0].operation, 'delete');
  assert.equal(mvViolations[0].path, '/work/config/prod.yaml');

  const cpViolations = evaluateCallFileViolations({
    command: 'cp notes.txt config/secret.yaml .',
    filePolicy: configReadDeny,
    workspaceRoot: '/work',
  });
  assert.equal(cpViolations.length, 1);
  assert.equal(cpViolations[0].operation, 'read');
  assert.equal(cpViolations[0].path, '/work/config/secret.yaml');
});
