import test from 'node:test';
import assert from 'node:assert/strict';
import { callCategory } from './call-category.mjs';

test('callCategory unwraps shell -ce, -c --, and env-prefixed shell argv arrays', () => {
  assert.equal(callCategory('Bash', JSON.stringify({ command: ['bash', '-c', '--', 'rm -rf dist'] })).category, 'delete');
  assert.equal(callCategory('Bash', JSON.stringify({ command: 'bash -c -- "rm -rf dist"' })).category, 'delete');
  assert.equal(callCategory('Bash', JSON.stringify({ command: ['bash', '-ce', 'rm -rf dist'] })).category, 'delete');
  assert.equal(callCategory('Bash', JSON.stringify({ command: 'bash -ce "rm -rf dist"' })).category, 'delete');
  assert.equal(callCategory('Bash', JSON.stringify({ command: ['env', 'FOO=1', '/bin/bash', '-c', 'npm test'] })).category, 'test');
  assert.equal(callCategory('Bash', JSON.stringify({ command: ['bash', '-eo', 'pipefail', '-c', 'pytest -q'] })).category, 'test');
  assert.equal(callCategory('Bash', JSON.stringify({ command: ['/bin/ksh', '-c', 'git push'] })).category, 'git');
});
