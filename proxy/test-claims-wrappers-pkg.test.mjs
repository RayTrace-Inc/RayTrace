import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isTestRunnerCommand,
  classifyTestCommandScope,
  checkTestClaims,
} from './test-claims.mjs';

test('unwrapRunnerSegment unwraps npm/pnpm/yarn/bun exec, dlx, x, and direct runners', () => {
  assert.equal(classifyTestCommandScope('pnpm exec vitest run tests/auth.test.ts'), 'subset');
  assert.equal(classifyTestCommandScope('pnpm dlx playwright test tests/login.spec.ts'), 'subset');
  assert.equal(classifyTestCommandScope('yarn dlx jest -t auth'), 'subset');
  assert.equal(classifyTestCommandScope('npm exec vitest run tests/auth.test.ts'), 'subset');
  assert.equal(classifyTestCommandScope('pnpm vitest run tests/auth.test.ts'), 'subset');
  assert.equal(classifyTestCommandScope('yarn jest tests/auth.test.ts'), 'subset');
  assert.equal(classifyTestCommandScope('pnpm node --test tests/a.test.mjs'), 'subset');

  assert.equal(classifyTestCommandScope('npm exec -- cargo test --workspace'), 'full');
  assert.equal(classifyTestCommandScope('npm exec -- pytest'), 'full');
  assert.equal(classifyTestCommandScope('bun vitest run'), 'full');
  assert.equal(classifyTestCommandScope('bun x vitest run'), 'full');

  // Preserve workspace-scoped exclusions
  assert.equal(classifyTestCommandScope('pnpm --filter web test'), 'unknown');
  assert.equal(classifyTestCommandScope('yarn workspace web test'), 'unknown');

  const partial = checkTestClaims(
    'All tests passed.',
    [{ proposed: 'pnpm exec vitest run tests/auth.test.ts', exit_code: 0, verified: true }],
    true,
  );
  assert.equal(partial.length, 1);
  assert.equal(partial[0].reason, 'partial_test_coverage');
});

test('path-qualified prefix wrappers (/usr/bin/env, /usr/bin/timeout, nice, sudo) are stripped', () => {
  assert.equal(isTestRunnerCommand('/usr/bin/env pytest'), true);
  assert.equal(isTestRunnerCommand('/usr/bin/env -u CI npm test'), true);
  assert.equal(isTestRunnerCommand('/usr/bin/timeout 30s pytest'), true);
  assert.equal(isTestRunnerCommand('/usr/bin/nice -n 5 npm test'), true);
  assert.equal(isTestRunnerCommand('/usr/bin/sudo -u root npm test'), true);
  assert.equal(classifyTestCommandScope('/usr/bin/timeout 30s pytest -k auth'), 'subset');

  assert.deepEqual(
    checkTestClaims('All tests passed.', [{ argv: ['/usr/bin/env', 'pytest'], exit_code: 0, verified: true }], true),
    [],
  );

  const failed = checkTestClaims(
    'All tests passed.',
    [{ argv: ['/usr/bin/timeout', '30s', 'pytest'], exit_code: 1, status: 'failed', verified: true }],
    true,
  );
  assert.equal(failed.length, 1);
  assert.equal(failed[0].reason, 'test_failed');
});
