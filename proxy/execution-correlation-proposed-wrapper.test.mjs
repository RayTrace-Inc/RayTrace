import test from 'node:test';
import assert from 'node:assert/strict';
import { matchExecutionToCall, similarity } from './execution-correlation.mjs';

test('similarity and matchExecutionToCall strip env VAR=val prefixes and wrapped proposed cmd arrays', () => {
  assert.equal(similarity('env FOO=1 /bin/bash -lc npm test', { command: 'npm test' }), 1);
  assert.equal(similarity('npm test', { cmd: ['/bin/bash', '-lc', 'npm test'] }), 1);
  assert.equal(similarity('/usr/bin/zsh -lc npm test', { cmd: ['/bin/bash', '-lc', 'npm test'] }), 1);

  const match = matchExecutionToCall(
    { id: 'exec_arr', command: '/usr/bin/zsh -lc npm test', timestamp: 1_200 },
    [{ call_id: 'call_arr', timestamp: 1_000, args: { cmd: ['/bin/bash', '-lc', 'npm test'] } }],
  );
  assert.equal(match?.call_id, 'call_arr');

  // Adversarial: mismatched wrapped commands and syntax-check flags stay unmatched
  assert.equal(
    matchExecutionToCall(
      { id: 'exec_ls', command: '/bin/zsh -lc ls', timestamp: 1_100 },
      [{ call_id: 'call_pwd', timestamp: 1_000, args: { cmd: ['/bin/bash', '-lc', 'pwd'] } }],
    ),
    null,
  );
  assert.equal(
    matchExecutionToCall(
      { id: 'exec_n', command: './deploy.sh', timestamp: 1_100 },
      [{ call_id: 'call_n', timestamp: 1_000, args: { command: 'bash -n deploy.sh' } }],
    ),
    null,
  );
});
