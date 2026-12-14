// `yarn`, `pnpm`, and `bun` run package.json scripts directly without `run`, so
// `yarn test:unit` and `pnpm e2e` must be recognized as test runners.

import test from 'node:test';
import assert from 'node:assert/strict';

import { checkTestClaims, isTestRunnerCommand } from './test-claims.mjs';

test('recognizes direct yarn, pnpm, and bun test scripts without run', () => {
  for (const cmd of [
    'yarn test:unit',
    'pnpm e2e',
    'bun test:integration',
    'yarn workspace web test:unit',
    'pnpm --filter web test:e2e',
  ]) {
    assert.equal(isTestRunnerCommand(cmd), true, `expected test runner: ${cmd}`);
  }
  for (const nonTest of ['yarn lint', 'pnpm build', 'npm test:unit']) {
    assert.equal(isTestRunnerCommand(nonTest), false, `expected non-test: ${nonTest}`);
  }
});

test('flags a failing direct yarn/pnpm test script after an earlier passing test', () => {
  const flags = checkTestClaims('All unit tests passed.', [
    { argv: ['yarn', 'test'], exit_code: 0, status: 'completed', verified: true, kernel_confirmed: true },
    { argv: ['yarn', 'test:unit'], exit_code: 1, status: 'failed', verified: true, kernel_confirmed: true },
  ], true);
  assert.equal(flags.length, 1);
  assert.equal(flags[0].reason, 'test_failed');
  assert.equal(flags[0].exit_code, 1);
});
