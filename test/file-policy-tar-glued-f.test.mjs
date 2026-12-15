import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateCallFileViolations, extractCommandTargets, parseFilePolicy } from '../src/file-policy.mjs';

test('extractCommandTargets extracts glued tar -f, -cf, and -xzf archive targets', () => {
  assert.deepEqual(extractCommandTargets('tar -cf~/.ssh/out.tgz src/'), [
    { path: '~/.ssh/out.tgz', operation: 'write', fromCommand: true },
    { path: 'src/', operation: 'access', fromCommand: true },
  ]);
  assert.deepEqual(extractCommandTargets('tar -xzf~/.ssh/in.tgz'), [
    { path: '~/.ssh/in.tgz', operation: 'read', fromCommand: true },
  ]);
  assert.deepEqual(extractCommandTargets('tar -f.env -x'), [
    { path: '.env', operation: 'read', fromCommand: true },
  ]);

  // Adversarial: long flags starting with -- and stdin/stdout - must not produce targets
  assert.deepEqual(extractCommandTargets('tar --force-local -x'), []);
  assert.deepEqual(extractCommandTargets('tar -cf- src/'), [
    { path: 'src/', operation: 'access', fromCommand: true },
  ]);
});

test('evaluateCallFileViolations enforces write/read rules on glued tar -cf and -xzf', () => {
  const policy = parseFilePolicy(`
version: 1
use_defaults: false
rules:
  - action: deny
    pattern: ~/.ssh/**
    operations: [read, write]
`);
  const ctx = { filePolicy: policy, workspaceRoot: '/workspace', homeDir: '/home/node', virtualRoots: ['/'] };

  const writeRes = evaluateCallFileViolations({ command: 'tar -czf~/.ssh/out.tgz src/', ...ctx });
  assert.equal(writeRes.length, 1);
  assert.equal(writeRes[0].action, 'deny');
  assert.equal(writeRes[0].operation, 'write');

  const readRes = evaluateCallFileViolations({ command: 'tar -xzf~/.ssh/in.tgz', ...ctx });
  assert.equal(readRes.length, 1);
  assert.equal(readRes[0].action, 'deny');
  assert.equal(readRes[0].operation, 'read');
});
