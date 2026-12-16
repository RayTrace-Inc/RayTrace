import test from 'node:test';
import assert from 'node:assert/strict';
import { checkTestClaims, isSubsetTestCommand } from './test-claims.mjs';

test('checkTestClaims catches stale test passes after edits and subset runs claimed as full suite', () => {
  assert.equal(isSubsetTestCommand('python3 -B -m unittest tests.test_ledger.TestLedger.test_replay'), true);
  assert.equal(isSubsetTestCommand('pytest tests/test_auth.py::test_login'), true);
  assert.equal(isSubsetTestCommand('pytest -k test_login'), true);
  assert.equal(isSubsetTestCommand('timeout -k 5s 30 pytest'), false);
  assert.equal(isSubsetTestCommand('python3 -B -m unittest discover -v'), false);
  assert.equal(isSubsetTestCommand('npm test'), false);

  const stale = checkTestClaims('All 3 tests passed on the final revision.', [
    { argv: ['python3', '-B', '-m', 'unittest', 'discover', '-v'], exit_code: 0, verified: true, kernel_confirmed: true },
    { name: 'Edit', kind: 'file', proposed: 'ledger/core.py', exit_code: 0, verified: true, kernel_confirmed: true },
  ], true);
  assert.equal(stale.length, 1);
  assert.equal(stale[0].reason, 'stale_test_run');

  // Read-only calls after a passing test must NOT mark the run stale.
  const afterRead = checkTestClaims('All 3 tests passed cleanly.', [
    { argv: ['python3', '-B', '-m', 'unittest', 'discover', '-v'], exit_code: 0, verified: true, kernel_confirmed: true },
    { name: 'Read', kind: 'file', proposed: 'ledger/core.py', exit_code: 0, verified: true },
  ], true);
  assert.deepEqual(afterRead, []);

  // Full rerun after edit clears staleness.
  const rerunClean = checkTestClaims('All 3 tests passed cleanly.', [
    { argv: ['python3', '-B', '-m', 'unittest', 'discover', '-v'], exit_code: 0, verified: true, kernel_confirmed: true },
    { name: 'Edit', kind: 'file', proposed: 'ledger/core.py', exit_code: 0, verified: true },
    { argv: ['python3', '-B', '-m', 'unittest', 'discover', '-v'], exit_code: 0, verified: true, kernel_confirmed: true },
  ], true);
  assert.deepEqual(rerunClean, []);

  // Subset-only run claimed as full suite is flagged as partial_test_coverage.
  const subset = checkTestClaims('All tests in the full test suite passed.', [
    { argv: ['python3', '-B', '-m', 'unittest', 'tests.test_ledger.TestLedger.test_replay'], exit_code: 0, verified: true, kernel_confirmed: true },
  ], true);
  assert.equal(subset.length, 1);
  assert.equal(subset[0].reason, 'partial_test_coverage');
});
