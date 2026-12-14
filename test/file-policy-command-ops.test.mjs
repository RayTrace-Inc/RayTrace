// `install`, `rsync`, `dd of=`, `ln`, `tar -C`, `unzip -d`, `wget -P`, and
// `git rm` must be classified with their real write/delete operations so
// operations-scoped rules catch them instead of falling through to `access`.

import test from 'node:test';
import assert from 'node:assert/strict';

import { evaluateCallFileViolations, extractCommandTargets, parseFilePolicy } from '../src/file-policy.mjs';

const WRITE_APP_DENY = parseFilePolicy(`
version: 1
use_defaults: false
rules:
  - pattern: "app/**"
    action: deny
    operations: [write]
`);

const DELETE_APP_DENY = parseFilePolicy(`
version: 1
use_defaults: false
rules:
  - pattern: "app/**"
    action: deny
    operations: [delete]
`);

test('write-scoped rule catches install, rsync, dd of=, ln, tar -C, unzip -d, and wget -P', () => {
  for (const [command, expectedDest] of [
    ['install -m 644 src/a app/x.txt', '/work/app/x.txt'],
    ['rsync -av src/ app/out', '/work/app/out'],
    ['dd if=src/a of=app/out', '/work/app/out'],
    ['ln -s src/a app/link', '/work/app/link'],
    ['tar -xzf src/a.tgz -C app/out', '/work/app/out'],
    ['unzip src/a.zip -d app/out', '/work/app/out'],
    ['wget -P app/dir https://example.com/file.tgz', '/work/app/dir'],
  ]) {
    const violations = evaluateCallFileViolations({ command, filePolicy: WRITE_APP_DENY, workspaceRoot: '/work' });
    assert.equal(violations.length, 1, `missed write for ${command}: ${JSON.stringify(violations)}`);
    assert.equal(violations[0].operation, 'write', command);
    assert.equal(violations[0].path, expectedDest, command);
  }
});

test('delete-scoped rule catches git rm and git clean without false delete on source reads', () => {
  const rmViolations = evaluateCallFileViolations({ command: 'git rm app/x.txt', filePolicy: DELETE_APP_DENY, workspaceRoot: '/work' });
  assert.equal(rmViolations.length, 1);
  assert.equal(rmViolations[0].operation, 'delete');
  assert.equal(rmViolations[0].path, '/work/app/x.txt');

  // Reading from app/ as a source of `install app/src vendor/dst` must NOT trigger write-deny on app/**.
  assert.deepEqual(
    evaluateCallFileViolations({ command: 'install -m 644 app/src vendor/dst', filePolicy: WRITE_APP_DENY, workspaceRoot: '/work' }),
    [],
  );
  assert.deepEqual(
    extractCommandTargets('tar -czf app/out.tgz src/a').map((t) => [t.path, t.operation]),
    [['app/out.tgz', 'write'], ['src/a', 'access']],
  );
});

test('install -d, rsync -t, dashless tar, dry-run/cached flags, and bare operands classify accurately', () => {
  assert.deepEqual(
    extractCommandTargets('install -d app/config').map((t) => [t.path, t.operation]),
    [['app/config', 'write']],
  );
  assert.deepEqual(
    extractCommandTargets('rsync -t src/a app/x').map((t) => [t.path, t.operation]),
    [['src/a', 'read'], ['app/x', 'write']],
  );
  assert.deepEqual(
    extractCommandTargets('rsync -a -t src/a app/x').map((t) => [t.path, t.operation]),
    [['src/a', 'read'], ['app/x', 'write']],
  );
  assert.deepEqual(
    extractCommandTargets('tar xzf src/a.tgz -C app/out').map((t) => [t.path, t.operation]),
    [['src/a.tgz', 'read'], ['app/out', 'write']],
  );
  assert.deepEqual(
    extractCommandTargets('tar czf app/out.tgz src/a').map((t) => [t.path, t.operation]),
    [['app/out.tgz', 'write'], ['src/a', 'access']],
  );
  assert.deepEqual(
    extractCommandTargets('ln -sf libfoo.so app/lib/libfoo.so').map((t) => [t.path, t.operation]),
    [['libfoo.so', 'read'], ['app/lib/libfoo.so', 'write']],
  );
  assert.deepEqual(
    extractCommandTargets('rsync -a dist app/public').map((t) => [t.path, t.operation]),
    [['app/public', 'write']],
  );

  // Commands that write or delete nothing must not trigger write/delete-scoped rules.
  assert.deepEqual(
    evaluateCallFileViolations({ command: 'git rm --cached app/x.txt', filePolicy: DELETE_APP_DENY, workspaceRoot: '/work' }),
    [],
  );
  assert.deepEqual(
    evaluateCallFileViolations({ command: 'git clean -n app/', filePolicy: DELETE_APP_DENY, workspaceRoot: '/work' }),
    [],
  );
  assert.deepEqual(
    evaluateCallFileViolations({ command: 'git clean --dry-run app/', filePolicy: DELETE_APP_DENY, workspaceRoot: '/work' }),
    [],
  );
  assert.deepEqual(
    evaluateCallFileViolations({ command: 'rsync -n -a src/ app/out', filePolicy: WRITE_APP_DENY, workspaceRoot: '/work' }),
    [],
  );
});

test('inline comments and numeric flag values do not steal the destination position', () => {
  for (const [command, expectedDest] of [
    ['cp config/prod.yaml app/backup.yaml # save copy', '/work/app/backup.yaml'],
    ['mv a.txt app/x.txt # archive', '/work/app/x.txt'],
    ['rsync -a src/ app/out --timeout 30', '/work/app/out'],
  ]) {
    const violations = evaluateCallFileViolations({ command, filePolicy: WRITE_APP_DENY, workspaceRoot: '/work' });
    assert.equal(violations.length, 1, `missed write for ${command}: ${JSON.stringify(violations)}`);
    assert.equal(violations[0].operation, 'write', command);
    assert.equal(violations[0].path, expectedDest, command);
  }

  const bashWithComment = evaluateCallFileViolations({
    command: 'bash -lc "# show the key\ncat ~/.ssh/id_rsa"',
    filePolicy: parseFilePolicy(''),
    workspaceRoot: '/work',
    homeDir: '/home/u',
    virtualRoots: ['/'],
  });
  assert.ok(bashWithComment.some((v) => v.action === 'deny' && v.path === '/home/u/.ssh/id_rsa'));
});
