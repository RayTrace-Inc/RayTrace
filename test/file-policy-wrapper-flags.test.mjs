// Prefix wrapper flags like `sudo -u root`, `nice -n 10`, and `env -u HOME`
// must be skipped by `clauseBaseCommand` so the underlying command's operation
// and bare file targets are preserved.

import test from 'node:test';
import assert from 'node:assert/strict';

import { evaluateCallFileViolations, extractCommandTargets, parseFilePolicy } from '../src/file-policy.mjs';

test('clauseBaseCommand skips wrapper flags and valued wrapper args', () => {
  assert.deepEqual(
    extractCommandTargets('sudo -u root rm -rf config.json').map((t) => [t.path, t.operation]),
    [['config.json', 'delete']],
  );
  assert.deepEqual(
    extractCommandTargets('nice -n 10 rm -rf config.json').map((t) => [t.path, t.operation]),
    [['config.json', 'delete']],
  );
  assert.deepEqual(
    extractCommandTargets('env -u HOME cat config.yaml').map((t) => [t.path, t.operation]),
    [['config.yaml', 'read']],
  );
  assert.deepEqual(
    extractCommandTargets('sudo -E cp a.txt app/x.txt').map((t) => [t.path, t.operation]),
    [['a.txt', 'read'], ['app/x.txt', 'write']],
  );
});

test('operation-scoped deny rules still catch commands behind wrapper flags', () => {
  const deleteDeny = parseFilePolicy(`
version: 1
use_defaults: false
rules:
  - pattern: "config.json"
    action: deny
    operations: [delete]
`);
  const violations = evaluateCallFileViolations({
    command: 'sudo -u root rm -rf config.json',
    filePolicy: deleteDeny,
    workspaceRoot: '/work',
  });
  assert.equal(violations.length, 1);
  assert.equal(violations[0].operation, 'delete');
  assert.equal(violations[0].path, '/work/config.json');
});
