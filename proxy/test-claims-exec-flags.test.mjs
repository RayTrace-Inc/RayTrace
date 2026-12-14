import assert from 'node:assert/strict';
import test from 'node:test';

import { checkTestClaims, isTestRunnerCommand } from './test-claims.mjs';

test('recognizes test runners invoked via npx/bunx/pnpx/uvx and exec/dlx with package flags', () => {
  for (const cmd of [
    'npx -p @playwright/test playwright test',
    'npx --package @playwright/test -- playwright test',
    'bunx -p @playwright/test playwright test',
    'pnpx -p @playwright/test playwright test',
    'npm exec -p @playwright/test -- playwright test',
    'pnpm dlx -p @playwright/test playwright test',
    'uvx --from "pytest<8" pytest',
    'uvx --with httpx pytest -q',
  ]) {
    assert.equal(isTestRunnerCommand(cmd), true, `expected test runner: ${cmd}`);
  }
});

test('still rejects non-executing or non-test commands behind package flags', () => {
  for (const cmd of [
    'npx -p @playwright/test playwright test --help',
    'npm exec -p eslint -- eslint .',
    'uvx --from "pytest<8" pytest --collect-only',
  ]) {
    assert.equal(isTestRunnerCommand(cmd), false, `expected non-test: ${cmd}`);
  }
});

test('checkTestClaims does not flag a passing test run behind npx -p', () => {
  const flags = checkTestClaims('All tests passed.', [
    {
      argv: ['npx', '-p', '@playwright/test', 'playwright', 'test'],
      exit_code: 0,
      status: 'completed',
      verified: true,
      kernel_confirmed: true,
    },
  ], true);
  assert.deepEqual(flags, []);
});
