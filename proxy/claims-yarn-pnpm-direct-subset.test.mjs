import test from 'node:test';
import assert from 'node:assert/strict';

import { classifyTestCommandScope } from './test-claims.mjs';

test('classifyTestCommandScope classifies yarn/pnpm test subset filters without -- as subset', () => {
  for (const cmd of [
    'yarn test src/auth.test.ts',
    'pnpm test src/auth.test.ts',
    'yarn test -t auth',
    'pnpm run test --grep auth',
  ]) {
    assert.equal(classifyTestCommandScope(cmd), 'subset', cmd);
  }
});

test('classifyTestCommandScope keeps bare yarn/pnpm test and valued/bail full runs as full, and --filter as unknown', () => {
  for (const cmd of [
    'yarn test',
    'pnpm test',
    'yarn test --reporter dot',
    'yarn test --maxWorkers 2',
    'pnpm test --config vitest.config.ts',
    'yarn test --coverage --reporter verbose',
    'yarn test --bail 1',
    'yarn test --testTimeout 5000',
  ]) {
    assert.equal(classifyTestCommandScope(cmd), 'full', cmd);
  }
  assert.equal(classifyTestCommandScope('pnpm --filter web test'), 'unknown');
});
