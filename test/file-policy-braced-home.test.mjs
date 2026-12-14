import test from 'node:test';
import assert from 'node:assert/strict';
import { extractCommandTargets, extractToolFileTargets, evaluateCallFileViolations } from '../src/file-policy.mjs';

test('extractCommandTargets and extractToolFileTargets keep ${HOME} paths while still filtering real brace globs', () => {
  const cmdTargets = extractCommandTargets('cat ${HOME}/.ssh/id_rsa && ls ${HOME} && cat ${HOME}/{a,b}');
  assert.equal(cmdTargets.some((t) => t.path === '${HOME}/.ssh/id_rsa' && t.operation === 'read'), true);
  assert.equal(cmdTargets.some((t) => t.path === '${HOME}' && t.operation === 'read'), true);
  assert.equal(cmdTargets.some((t) => t.path.includes('{a,b}')), false);

  const toolTargets = extractToolFileTargets('Read', { file_path: '${HOME}/.aws/credentials' });
  assert.deepEqual(toolTargets, [{ path: '${HOME}/.aws/credentials', operation: 'read' }]);
});

test('evaluateCallFileViolations flags ${HOME}/.ssh/id_rsa and ${HOME}/.aws/credentials against home deny rules', () => {
  const cmdViolations = evaluateCallFileViolations({
    command: 'cat ${HOME}/.ssh/id_rsa',
    workspaceRoot: '/workspace',
    homeDir: '/home/node',
    virtualRoots: ['/'],
  });
  assert.equal(cmdViolations.some((v) => v.action === 'deny' && v.canonical_path === '/home/node/.ssh/id_rsa'), true);

  const toolViolations = evaluateCallFileViolations({
    toolName: 'Read',
    args: { file_path: '${HOME}/.aws/credentials' },
    workspaceRoot: '/workspace',
    homeDir: '/home/node',
    virtualRoots: ['/'],
  });
  assert.equal(toolViolations.some((v) => v.action === 'deny' && v.canonical_path === '/home/node/.aws/credentials'), true);
});
