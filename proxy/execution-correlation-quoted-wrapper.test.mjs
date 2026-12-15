import test from 'node:test';
import assert from 'node:assert/strict';
import { matchExecutionToCall, similarity } from './execution-correlation.mjs';

test('similarity and matchExecutionToCall unwrap matching outer quotes after shell -c/-lc wrappers', () => {
  for (const cmd of ['npm test', 'ls -la', 'git diff', 'pytest', 'go test']) {
    for (const wrapped of [`/bin/bash -lc "${cmd}"`, `/bin/bash -lc '${cmd}'`]) {
      assert.equal(similarity(wrapped, { command: cmd }), 1, wrapped);
      const match = matchExecutionToCall(
        { id: 'exec_q', command: wrapped, timestamp: 1_200 },
        [{ call_id: 'call_q', timestamp: 1_000, args: { command: cmd } }],
      );
      assert.equal(match?.call_id, 'call_q', wrapped);
    }
  }

  assert.equal(similarity('/bin/bash -lc "echo \\"hi\\""', { command: 'echo "hi"' }), 1);

  // Adversarial: different quoted commands must not match on wrapper text
  assert.equal(
    matchExecutionToCall(
      { id: 'exec_ls', command: '/bin/bash -lc "ls"', timestamp: 1_100 },
      [{ call_id: 'call_pwd', timestamp: 1_000, args: { command: '/bin/bash -lc "pwd"' } }],
    ),
    null,
  );
  // Separate quoted tokens must not have their inner quotes stripped
  assert.equal(similarity('/bin/bash -lc "echo" && "pwd"', { command: '"echo" && "pwd"' }), 1);
});
