import test from 'node:test';
import assert from 'node:assert/strict';
import { isTestRunnerCommand, checkTestClaims } from './test-claims.mjs';

test('isTestRunnerCommand preserves inner runner flags and launcher script args', () => {
  for (const cmd of [
    'npx node --test',
    'bunx node --test',
    'pnpx python -m pytest',
    'pnpm exec node --test',
    'npm exec -- node --test',
    'pnpm node --test',
    'yarn python -m pytest',
    'hatch run test -v',
    'pdm run test:unit -k auth',
  ]) {
    assert.equal(isTestRunnerCommand(cmd), true, `expected test runner: ${cmd}`);
  }
});

test('checkTestClaims does not emit false no_test_run warnings for wrapped flag-driven runners', () => {
  const flags = checkTestClaims('All tests passed.', [
    { kind: 'command', name: 'Bash', proposed: 'pnpm exec node --test', verified: true, exit_code: 0 },
  ]);
  assert.deepEqual(flags, []);
});
