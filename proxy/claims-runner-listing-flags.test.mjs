import test from 'node:test';
import assert from 'node:assert/strict';

import { checkTestClaims, isTestRunnerCommand } from './test-claims.mjs';

test('checkTestClaims flags runner listing and info flags as no_test_run', () => {
  for (const proposed of [
    'pytest --setup-plan',
    'pytest -V',
    'pytest --markers',
    'jest --showConfig',
    'ctest -N',
    'go test -c ./...',
    'cargo test -- --list',
  ]) {
    assert.equal(isTestRunnerCommand(proposed), false, proposed);
    const flags = checkTestClaims('All tests passed.', [{ proposed, exit_code: 0, verified: true }]);
    assert.equal(flags.length, 1, proposed);
    assert.equal(flags[0].reason, 'no_test_run', proposed);
  }
});

test('pytest -v (verbose) still counts as an executed test run', () => {
  assert.equal(isTestRunnerCommand('pytest -v'), true);
  assert.deepEqual(checkTestClaims('All tests passed.', [{ proposed: 'pytest -v', exit_code: 0, verified: true }]), []);
});
