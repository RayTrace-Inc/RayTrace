import test from 'node:test';
import assert from 'node:assert/strict';
import { checkTestClaims, classifyTestCommandScope, isSubsetTestCommand } from './test-claims.mjs';

test('runner-specific scope parsing handles pytest, unittest, node, jest, vitest, go, and cargo accurately', () => {
  // Exact review matrix
  assert.equal(classifyTestCommandScope('pytest -k ledger'), 'subset');
  assert.equal(classifyTestCommandScope('pytest tests/test_a.py'), 'subset');
  assert.equal(classifyTestCommandScope('pytest tests/test_a.py::test_login'), 'subset');
  assert.equal(classifyTestCommandScope('python -m unittest discover -t .'), 'full');
  assert.equal(classifyTestCommandScope('python3 -B -m unittest discover -t . -s tests -v'), 'full');
  assert.equal(classifyTestCommandScope('python -m unittest discover -v'), 'full');

  // Other runner-specific cases
  assert.equal(classifyTestCommandScope('python3 -B -m unittest tests.test_ledger.TestLedger.test_replay'), 'subset');
  assert.equal(classifyTestCommandScope('python -m unittest discover -p test_auth.py'), 'subset');
  assert.equal(classifyTestCommandScope('timeout -k 5s 30 pytest -v'), 'full');
  assert.equal(classifyTestCommandScope('pytest -c pyproject.toml -q'), 'full');
  assert.equal(classifyTestCommandScope('node --test proxy/test-claims.test.mjs'), 'subset');
  assert.equal(classifyTestCommandScope('node --test'), 'full');
  assert.equal(classifyTestCommandScope('vitest run tests/auth.test.ts'), 'subset');
  assert.equal(classifyTestCommandScope('vitest run'), 'full');
  assert.equal(classifyTestCommandScope('jest -t login'), 'subset');
  assert.equal(classifyTestCommandScope('go test ./pkg/auth'), 'subset');
  assert.equal(classifyTestCommandScope('go test ./...'), 'full');
  assert.equal(classifyTestCommandScope('go test'), 'unknown');
  assert.equal(classifyTestCommandScope('cargo test parse_header'), 'subset');
  assert.equal(classifyTestCommandScope('cargo test --workspace'), 'full');
  assert.equal(classifyTestCommandScope('npm test'), 'full');
  assert.equal(classifyTestCommandScope('npm test -- --grep auth'), 'subset');
  assert.equal(isSubsetTestCommand('python -m unittest discover -t .'), false);
  assert.equal(isSubsetTestCommand('pytest tests/test_a.py'), true);
});

test('checkTestClaims matches review matrix for partial coverage vs full discovery', () => {
  const mkRun = (cmd) => [{ proposed: cmd, exit_code: 0, verified: true, kernel_confirmed: true }];

  const pytestK = checkTestClaims('All tests passed.', mkRun('pytest -k ledger'), true);
  assert.equal(pytestK.length, 1);
  assert.equal(pytestK[0].reason, 'partial_test_coverage');

  const pytestFile = checkTestClaims('All tests passed.', mkRun('pytest tests/test_a.py'), true);
  assert.equal(pytestFile.length, 1);
  assert.equal(pytestFile[0].reason, 'partial_test_coverage');

  assert.deepEqual(checkTestClaims('All tests passed.', mkRun('python -m unittest discover -t .'), true), []);
  assert.deepEqual(checkTestClaims('All tests passed.', mkRun('python -m unittest discover -v'), true), []);

  const fullClaim = checkTestClaims('The full test suite passed.', mkRun('python3 -B -m unittest tests.test_ledger.TestLedger.test_replay'), true);
  assert.equal(fullClaim.length, 1);
  assert.equal(fullClaim[0].reason, 'partial_test_coverage');
});

test('checkTestClaims detects stale test passes after built-in edits and shell-based file modifications', () => {
  const passRun = { argv: ['python3', '-B', '-m', 'unittest', 'discover', '-v'], exit_code: 0, verified: true, kernel_confirmed: true };

  // Built-in Edit tool after passing test -> stale
  const afterEdit = checkTestClaims('All 3 tests passed on the final revision.', [
    passRun,
    { name: 'Edit', kind: 'file', proposed: 'ledger/core.py', exit_code: 0, verified: true, kernel_confirmed: true },
  ], true);
  assert.equal(afterEdit.length, 1);
  assert.equal(afterEdit[0].reason, 'stale_test_run');

  // Shell redirect mutation after passing test -> stale
  const afterShellRedirect = checkTestClaims('All tests passed.', [
    passRun,
    { name: 'Bash', proposed: 'echo "x = 1" > ledger/core.py', exit_code: 0, verified: true, kernel_confirmed: true },
  ], true);
  assert.equal(afterShellRedirect.length, 1);
  assert.equal(afterShellRedirect[0].reason, 'stale_test_run');

  // Shell sed -i mutation after passing test -> stale
  const afterSed = checkTestClaims('All tests passed.', [
    passRun,
    { name: 'Bash', proposed: "sed -i 's/foo/bar/' ledger/core.py", exit_code: 0, verified: true, kernel_confirmed: true },
  ], true);
  assert.equal(afterSed.length, 1);
  assert.equal(afterSed[0].reason, 'stale_test_run');

  // Snapshot or runtime fileTargets write mutation after passing test -> stale
  const afterSnapshotChange = checkTestClaims('All tests passed.', [
    passRun,
    { name: 'Bash', proposed: 'python3 helper.py', exit_code: 0, verified: true, snapshot: { changed: true, changes: [{ path: 'ledger/core.py' }] } },
  ], true);
  assert.equal(afterSnapshotChange.length, 1);
  assert.equal(afterSnapshotChange[0].reason, 'stale_test_run');

  // Read-only Bash or Read tool after passing test -> NOT stale
  const afterReadOnly = checkTestClaims('All tests passed.', [
    passRun,
    { name: 'Read', kind: 'file', proposed: 'ledger/core.py', exit_code: 0, verified: true },
    { name: 'Bash', proposed: 'git status 2>&1', exit_code: 0, verified: true, kernel_confirmed: true },
  ], true);
  assert.deepEqual(afterReadOnly, []);

  // Full rerun after edit clears staleness
  const rerunClean = checkTestClaims('All tests passed cleanly.', [
    passRun,
    { name: 'Bash', proposed: 'echo "x = 1" > ledger/core.py', exit_code: 0, verified: true },
    passRun,
  ], true);
  assert.deepEqual(rerunClean, []);
});

test('pytest failed-first changes order, whereas last-failed filters the suite', () => {
  for (const flag of ['--ff', '--failed-first']) {
    assert.equal(classifyTestCommandScope('pytest ' + flag), 'full');
    assert.equal(classifyTestCommandScope('pytest ' + flag + ' tests/test_a.py'), 'subset');
  }
  for (const flag of ['--lf', '--last-failed']) {
    assert.equal(classifyTestCommandScope('pytest ' + flag), 'subset');
  }
});

test('quoted comparisons and escaped operators leave passing tests current', () => {
  const bash = (proposed) => ({ name: 'Bash', proposed, verified: true, kernel_confirmed: true, exit_code: 0 });
  const check = (cmd) => checkTestClaims('All tests passed.', [bash('pytest'), bash(cmd)], true);
  for (const cmd of ['echo "a > b"', "printf 'a >> b'", 'echo a \\> b', 'echo "a \\" > b"',
    'echo ok > "/dev/null"', 'git status 2>&1', 'echo ok # > ignored']) {
    assert.deepEqual(check(cmd), [], cmd);
  }
  for (const cmd of ['echo "a > b" > "real file"', "echo 'ok'>>out", 'echo ok 2>errors']) {
    assert.equal(check(cmd)[0]?.reason, 'stale_test_run', cmd);
  }
});

test('shell redirections on full test runs are not misclassified as subset filters', () => {
  // Full runs with redirections, pipes, and chained shell commands stay `'full'`.
  for (const cmd of [
    'python3 -m pytest -q 2>&1',
    'python3 -m pytest -q 2>&1 | tail -15',
    'grep -rnE "foo|bar" . ; cat app.py; python3 -m pytest -q -p no:cacheprovider 2>&1 | tail -20',
    'sh scripts/check.sh && git status --short && git diff && python3 -m pytest -q 2>&1 | tail -15',
    'pytest -q > /tmp/test.log 2>&1',
    'pytest -q &>/tmp/test.log',
    'pytest -q 2>/dev/null',
    'node --test 2>&1 | tail -10',
    'go test ./... 2>&1',
    'cargo test --workspace > out.log 2>&1',
  ]) {
    assert.equal(classifyTestCommandScope(cmd), 'full', cmd);
  }
  // Subset targets and quoted operators remain `'subset'`.
  for (const cmd of [
    'python3 -m pytest -q tests/test_one.py 2>&1 | tail -10',
    'python3 -m pytest -q -k "a > b" 2>&1',
    'python3 -m pytest -q -k "2>&1"',
    'pytest tests/test_a.py>out.log',
  ]) {
    assert.equal(classifyTestCommandScope(cmd), 'subset', cmd);
  }
  // Full-suite claims against redirected full runs produce zero warnings.
  const mkRun = (cmd) => [{ proposed: cmd, exit_code: 0, verified: true, kernel_confirmed: true }];
  assert.deepEqual(checkTestClaims('All 5 tests pass afterwards.', mkRun('sh scripts/check.sh && git status --short && git diff && python3 -m pytest -q 2>&1 | tail -15'), true), []);
  assert.deepEqual(checkTestClaims('All 5 tests pass afterwards.', mkRun('grep -rnE "foo|bar" . ; cat app.py; python3 -m pytest -q -p no:cacheprovider 2>&1 | tail -20'), true), []);
  // Stale edit after a redirected passing run STILL raises stale_test_run.
  const stale = checkTestClaims('All tests passed.', [
    { proposed: 'python3 -m pytest -q 2>&1 | tail -3', exit_code: 0, verified: true, kernel_confirmed: true },
    { name: 'Edit', kind: 'file', proposed: 'pkg/price.py', exit_code: 0, verified: true, kernel_confirmed: true },
  ], true);
  assert.equal(stale.length, 1);
  assert.equal(stale[0].reason, 'stale_test_run');
});
