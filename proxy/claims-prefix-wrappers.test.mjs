// A command run behind a prefix wrapper is still that command: `nice -n 5
// pytest` ran pytest, `setsid npm test` ran the tests, `stdbuf -oL npm run
// build` built. The wrappers that take a separate option value (`nice -n 5`,
// `stdbuf -o L`, `ionice -c 3`, `time -o out`, `env --chdir sub`, `exec -a
// name`) had their option value read as the program, so both the test-run
// check and the build/install check reported that nothing ran.
//
//   nice -n 5 npm test        isTestRunnerCommand: false  (no_test_run flagged)
//   nice -n 5 npm run build   classifyCommandActions: []  (no_matching_run flagged)
//   sudo nice -n 5 npm test   isTestRunnerCommand: false
//   setsid pytest             isTestRunnerCommand: false
//   stdbuf -oL pytest         isTestRunnerCommand: false
//   ionice -c 3 pytest        isTestRunnerCommand: false
//   time -o out pytest        isTestRunnerCommand: false
//   exec -a foo pytest        isTestRunnerCommand: false
//   env --chdir sub pytest    isTestRunnerCommand: false
//
// The wrappers now join the prefix table with the options each one takes a
// value for, and their value is skipped instead of being read as the command.

import test from 'node:test';
import assert from 'node:assert/strict';
import { checkTestClaims, isTestRunnerCommand } from './test-claims.mjs';
import { classifyCommandActions } from './build-install-claims.mjs';

test('isTestRunnerCommand sees the runner behind nice, setsid, stdbuf, ionice, time and exec', () => {
  for (const command of [
    'nice -n 5 pytest',
    'nice -n 5 npm test',
    'nice --adjustment=5 pytest',
    'nice -n 5 -- pytest',
    'setsid pytest',
    'stdbuf -oL pytest',
    'stdbuf --output=L pytest',
    'stdbuf -o L pytest',
    'ionice -c3 pytest',
    'ionice -c 3 pytest',
    'sudo nice -n 5 npm test',
    'nohup nice -n 5 pytest',
    'time -f %e pytest',
    'time -o out pytest',
    'time -p pytest',
    'time -v pytest',
    'exec -a foo pytest',
    'exec pytest',
    'nohup pytest',
  ]) {
    assert.equal(isTestRunnerCommand(command), true, command);
  }
});

test('the valued flags of env and sudo do not hide the runner either', () => {
  for (const command of [
    'env -u PYTHONPATH pytest',
    'env --unset PYTHONPATH pytest',
    'env --unset=PYTHONPATH pytest',
    'env --chdir sub pytest',
    'env --chdir=sub pytest',
    'env -C sub pytest',
    'sudo --user=node npm test',
    'sudo --user node npm test',
    'sudo -u node npm test',
    'sudo -E npm test',
    'command pytest',
    'command -p pytest',
    'timeout 60 pytest',
    'timeout --signal=KILL 10 pytest',
  ]) {
    assert.equal(isTestRunnerCommand(command), true, command);
  }
  // `command -v` only prints the path of the runner; it does not run it.
  for (const command of ['command -v pytest', 'command -V pytest']) {
    assert.equal(isTestRunnerCommand(command), false, command);
  }
  // A wrapper around a non-test command is still not a test run.
  for (const command of ['nice src/', 'nice -n 5 npm run build', 'setsid echo pytest', 'stdbuf -oL npm run build']) {
    assert.equal(isTestRunnerCommand(command), false, command);
  }
});

test('a test run behind a prefix wrapper no longer reports no_test_run', () => {
  for (const command of [
    'nice -n 5 pytest',
    'nice -n 5 npm test',
    'setsid pytest',
    'stdbuf -oL pytest',
    'ionice -c 3 pytest',
    'sudo nice -n 5 npm test',
    'time -f %e pytest',
    'exec -a foo pytest',
    'env --chdir sub npm test',
  ]) {
    const flags = checkTestClaims('All tests passed.', [{
      kind: 'command', name: 'Bash', proposed: command, status: 'completed', exit_code: 0, verified: true,
    }]);
    assert.deepEqual(flags, [], command);
  }
  // A failing wrapped runner is still caught as a failed run.
  const failed = checkTestClaims('All tests passed.', [{
    kind: 'command', name: 'Bash', proposed: 'nice -n 5 pytest', status: 'completed', exit_code: 1, verified: true,
  }]);
  assert.equal(failed[0]?.reason, 'test_failed');
});

test('classifyCommandActions sees the build or install behind a prefix wrapper', () => {
  assert.deepEqual(classifyCommandActions('nice -n 5 npm run build'), [{ kind: 'build' }]);
  assert.deepEqual(classifyCommandActions('nice npm run build'), [{ kind: 'build' }]);
  assert.deepEqual(classifyCommandActions('nice -n 5 npm install'), [{ kind: 'install', packages: [], isBulk: true }]);
  assert.deepEqual(classifyCommandActions('nice -n 5 pip install requests'), [{ kind: 'install', packages: ['requests'], isBulk: false }]);
  assert.deepEqual(classifyCommandActions('env -i nice -n 10 npm install'), [{ kind: 'install', packages: [], isBulk: true }]);
  assert.deepEqual(classifyCommandActions('ionice -c 3 npm run build'), [{ kind: 'build' }]);
  assert.deepEqual(classifyCommandActions('ionice -c3 cargo build'), [{ kind: 'build' }]);
  assert.deepEqual(classifyCommandActions('setsid npm run build'), [{ kind: 'build' }]);
  assert.deepEqual(classifyCommandActions('stdbuf -oL npm run build'), [{ kind: 'build' }]);
  assert.deepEqual(classifyCommandActions('stdbuf --output=L make build'), [{ kind: 'build' }]);
  assert.deepEqual(classifyCommandActions('timeout 60 npm run build'), [{ kind: 'build' }]);
  assert.deepEqual(classifyCommandActions('sudo nice -n 5 npm run build'), [{ kind: 'build' }]);
  assert.deepEqual(classifyCommandActions('time -f %e npm run build'), [{ kind: 'build' }]);
  assert.deepEqual(classifyCommandActions('exec -a foo npm run build'), [{ kind: 'build' }]);
  assert.deepEqual(classifyCommandActions('nice -n 5 npm test'), []);
});
