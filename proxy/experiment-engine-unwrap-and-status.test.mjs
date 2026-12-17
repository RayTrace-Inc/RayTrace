import test from 'node:test';
import assert from 'node:assert/strict';
import { proposedCommand, evidenceFor } from './experiment-engine.mjs';

test('proposedCommand unwraps env, -eo pipefail -c, -ce, -c --, and ksh argv wrappers', () => {
  assert.equal(proposedCommand({ command: ['bash', '-c', '--', 'rm -rf dist'] }), 'rm -rf dist');
  assert.equal(proposedCommand({ command: ['bash', '-ce', 'pytest -q'] }), 'pytest -q');
  assert.equal(proposedCommand({ command: ['bash', '-eo', 'pipefail', '-c', 'npm test'] }), 'npm test');
  assert.equal(proposedCommand({ command: ['env', 'FOO=1', '/bin/ksh', '-c', 'git status'] }), 'git status');
});

test('evidenceFor treats status error and non-zero Exit code lines as failed tool results', () => {
  const items = evidenceFor({
    input: [
      { type: 'function_call', call_id: 'c1', name: 'Bash', arguments: '{"command":"false"}' },
      { type: 'function_call_output', call_id: 'c1', status: 'error', output: 'done' },
      { type: 'function_call', call_id: 'c2', name: 'Bash', arguments: '{"command":"pytest"}' },
      { type: 'function_call_output', call_id: 'c2', output: 'Exit code: 1\n1 failed' },
    ],
  }, 'ex-1');
  assert.equal(items[0].succeeded, false);
  assert.equal(items[1].succeeded, false);
});
