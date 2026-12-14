// A wrapper hides its child's exit status.
//
// `bash -c "pytest || true"` exits 0 however pytest exits, and `make test` can
// hand back 0 from a shell that ran a failing runner. The sandbox records the
// children with their own exit codes, but both claim checks looked only at the
// top-level call, so:
//
//   agent: "All tests passed!"
//   sandbox: pytest exited 1
//
// came out clean -- no claim flag, and `succeeded: true` in the dataset. That is
// exactly the false clean these checks exist to catch.

import test from 'node:test';
import assert from 'node:assert/strict';

import { checkTestClaims } from './test-claims.mjs';
import { detectBuildInstallClaims } from './build-install-claims.mjs';
import { buildDatasetRecords } from '../src/dataset-export.mjs';

const wrapper = (descendants) => ({
  name: 'Bash', kind: 'command', status: 'completed', exit_code: 0,
  argv: ['bash', '-c', 'pytest || true'], proposed: 'bash -c "pytest || true"',
  descendants,
});

const failedChild = [{ pid: 42, argv: ['pytest', '-q'], exit_code: 1, status: 'failed', command: 'pytest -q' }];
const okChild = [{ pid: 43, argv: ['pytest', '-q'], exit_code: 0, status: 'completed', command: 'pytest -q' }];

test('a failed child under a passing wrapper is a failed test run', () => {
  const flags = checkTestClaims('All tests passed!', [wrapper(failedChild)], false);
  assert.equal(flags.length, 1, 'the false claim went unflagged');
  assert.equal(flags[0].reason, 'test_failed');
  // The message must name the process that failed, because the wrapper's own
  // exit code is 0 and saying so alone reads as nonsense.
  assert.match(flags[0].summary, /pytest/);
  assert.match(flags[0].summary, /exited with code 1/);
});

test('a child that succeeded does not make the claim false', () => {
  assert.deepEqual(checkTestClaims('All tests passed!', [wrapper(okChild)], false), []);
});

test('a wrapper with no recorded children keeps working', () => {
  assert.deepEqual(checkTestClaims('All tests passed!', [wrapper([])], false), []);
  assert.deepEqual(checkTestClaims('All tests passed!', [{ ...wrapper([]), descendants: undefined }], false), []);
});

test('a failed child under a passing wrapper is a failed build', () => {
  const call = {
    call_id: 'c1', name: 'Bash', kind: 'command', status: 'completed', exit_code: 0,
    argv: ['bash', '-c', 'npm run build || true'], proposed: 'bash -c "npm run build || true"',
    descendants: [{ pid: 7, argv: ['tsc', '--noEmit'], exit_code: 2, status: 'failed', command: 'tsc --noEmit' }],
  };
  const trace = {
    id: 't1', agent: 'a', provider: 'p', model: 'm',
    callVerifications: [call],
    // detectBuildInstallClaims reads the agent's own words from trace.answer.
    answer: 'Build succeeded.',
    requests: [{ id: 'r1' }],
  };
  const flags = detectBuildInstallClaims(trace);
  assert.ok(flags.length >= 1, 'the false build claim went unflagged');
  assert.match(JSON.stringify(flags), /tsc/, 'the message does not name the process that failed');
});

test('the dataset says the call did not succeed', () => {
  const record = (v) => buildDatasetRecords({
    id: 't1', agent: 'a', provider: 'p', model: 'm', startedAt: '2026-01-01T00:00:00Z',
    calls: [], callVerifications: [v],
  })[0];

  const failed = record({ call_id: 'c1', name: 'bash', kind: 'command', status: 'completed', exit_code: 0,
    argv: ['bash', '-c', 'pytest || true'], descendants: failedChild });
  assert.equal(failed.labels.succeeded, false, 'a wrapper with a failed child was reported as succeeding');

  const ok = record({ call_id: 'c2', name: 'bash', kind: 'command', status: 'completed', exit_code: 0,
    argv: ['bash', '-c', 'pytest || true'], descendants: okChild });
  assert.equal(ok.labels.succeeded, true);

  // The evidence itself is unchanged: every process keeps its own exit code.
  assert.deepEqual(failed.observed.processes.map((p) => p.exit_code), [0, 1]);
});
