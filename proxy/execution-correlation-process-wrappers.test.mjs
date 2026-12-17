import test from 'node:test';
import assert from 'node:assert/strict';

import { matchBatch, similarity } from './execution-correlation.mjs';

test('similarity and matchBatch correlate commands wrapped with timeout, nice, nohup, stdbuf, ionice, and env -u', () => {
  const wrappers = [
    'timeout 30 npm test',
    'timeout -k 5 30s /bin/bash -c "npm test"',
    'nice -n 10 npm test',
    'nohup npm test',
    'stdbuf -oL npm test',
    'ionice -c 3 npm test',
    'env -u CI npm test',
  ];

  for (const wrapped of wrappers) {
    assert.equal(similarity(wrapped, { command: 'npm test' }), 1);
  }

  const matched = matchBatch(
    [{ id: 'e1', command: 'timeout -k 5 30s /bin/bash -c "npm test"', timestamp: 1000 }],
    [{ call_id: 'c1', args: JSON.stringify({ command: 'npm test' }), timestamp: 950 }],
  );
  assert.equal(matched.get('e1')?.call_id, 'c1');
});

test('does not strip unrelated commands or leave bare wrapper commands empty', () => {
  assert.equal(similarity('env', { command: 'env' }), 1);
  assert.equal(similarity('timeout 30 npm run build', { command: 'npm test' }) < 0.6, true);
});
