import test from 'node:test';
import assert from 'node:assert/strict';
import { matchExecutionToCall, similarity } from './execution-correlation.mjs';

test('similarity and matchExecutionToCall strip /usr/bin, env, bare shell, and split -l -c wrappers', () => {
  const candidates = [{ call_id: 'call_1', timestamp: 1_000, args: { command: 'npm test' } }];
  for (const wrapped of [
    '/usr/bin/bash -lc npm test',
    '/usr/bin/env bash -lc npm test',
    'bash -lc npm test',
    '/bin/bash -l -c npm test',
  ]) {
    assert.equal(similarity(wrapped, { command: 'npm test' }), 1, wrapped);
    const match = matchExecutionToCall({ id: 'exec_1', command: wrapped, timestamp: 1_200 }, candidates);
    assert.equal(match?.call_id, 'call_1', wrapped);
  }
});

test('similarity preserves escaped quotes inside Claude eval hook wrappers', () => {
  const executed = 'eval "export RAYTRACE_CALL_ID=c1\nnode -e \\"console.log(1)\\""';
  const args = { command: 'node -e "console.log(1)"' };
  assert.equal(similarity(executed, args), 1);
  const match = matchExecutionToCall(
    { id: 'exec_2', command: executed, timestamp: 2_100 },
    [{ call_id: 'call_2', timestamp: 2_000, args }],
  );
  assert.equal(match?.call_id, 'call_2');
});
