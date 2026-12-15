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

test('verbatim shell commands still score 1 and non-c shell flags do not strip or false-match', () => {
  for (const cmd of [
    'bash -x deploy.sh',
    'bash -n deploy.sh',
    'sh -c ls',
    'bash -lc "npm test"',
  ]) {
    assert.equal(similarity(cmd, { command: cmd }), 1, cmd);
    const match = matchExecutionToCall(
      { id: 'exec_v', command: cmd, timestamp: 1_100 },
      [{ call_id: 'call_v', timestamp: 1_000, args: { command: cmd } }],
    );
    assert.equal(match?.call_id, 'call_v', cmd);
  }

  const syntaxCheck = matchExecutionToCall(
    { id: 'exec_n', command: 'bash -n deploy.sh', timestamp: 1_100 },
    [{ call_id: 'call_run', timestamp: 1_000, args: { command: './deploy.sh' } }],
  );
  assert.equal(syntaxCheck, null);

  assert.equal(
    matchExecutionToCall(
      { id: 'exec_ls', command: '/bin/bash -lc ls', timestamp: 1_100 },
      [{ call_id: 'call_pwd', timestamp: 1_000, args: { command: '/bin/bash -lc pwd' } }],
    ),
    null,
  );
  assert.equal(
    matchExecutionToCall(
      { id: 'exec_push', command: '/bin/bash -lc git push -f', timestamp: 1_100 },
      [{ call_id: 'call_pull', timestamp: 1_000, args: { command: 'bash -lc git pull' } }],
    ),
    null,
  );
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
