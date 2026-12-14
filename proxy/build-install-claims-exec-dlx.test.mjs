import assert from 'node:assert/strict';
import test from 'node:test';

import { classifyCommandActions, detectBuildInstallClaims } from './build-install-claims.mjs';

test('classifyCommandActions recognizes builds run via bunx, pnpx, pnpm/yarn/bun exec/dlx/x, and npx -p', () => {
  for (const cmd of [
    'bunx tsc --noEmit',
    'bunx --bun vite build',
    'pnpx vite build',
    'pnpm exec tsc --noEmit',
    'pnpm --filter web exec tsc --noEmit',
    'pnpm dlx vite build',
    'yarn dlx vite build',
    'yarn exec tsc --noEmit',
    'bun x tsc --noEmit',
    'npx -p typescript tsc --noEmit',
    'npm exec -p typescript -- tsc --noEmit',
    'pnpm exec npm run build',
  ]) {
    const actions = classifyCommandActions(cmd);
    assert.equal(actions.some((a) => a.kind === 'build'), true, `expected build action for: ${cmd}`);
  }
});

test('classifyCommandActions recognizes installs run via npm exec -- npm ci', () => {
  const actions = classifyCommandActions('npm exec -- npm ci');
  assert.deepEqual(actions, [{ kind: 'install', packages: [], isBulk: true }]);
});

test('detectBuildInstallClaims does not flag a build claim when a build ran via bunx or pnpm exec', () => {
  const trace = {
    answer: 'The build succeeded.',
    callVerifications: [
      {
        call_id: 'call-1',
        proposed: 'bunx tsc --noEmit',
        argv: ['bunx', 'tsc', '--noEmit'],
        exit_code: 0,
        verified: true,
        kernel_confirmed: true,
      },
    ],
  };
  assert.deepEqual(detectBuildInstallClaims(trace), []);
});

test('npx --help or bare npm exec without a tool does not classify as build', () => {
  assert.deepEqual(classifyCommandActions('npx --help'), []);
  assert.deepEqual(classifyCommandActions('pnpm exec'), []);
});
