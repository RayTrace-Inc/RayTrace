import test from 'node:test';
import assert from 'node:assert/strict';

import { classifyTestCommandScope } from './test-claims.mjs';

test('classifyTestCommandScope does not let boolean -l or --bail swallow positional test paths', () => {
  for (const cmd of [
    'pytest -l tests/test_auth.py',
    'mocha --bail test/auth.js',
    'jest --bail tests/auth.test.js',
    'vitest run --bail=1 tests/auth.test.ts',
  ]) {
    assert.equal(classifyTestCommandScope(cmd), 'subset', cmd);
  }
});

test('classifyTestCommandScope keeps full-suite runs with -l, --bail, or numeric --bail N classified as full', () => {
  for (const cmd of [
    'pytest -l',
    'mocha --bail',
    'jest --bail',
    'vitest run --bail 1',
    'npx vitest --bail 2',
    'npx jest --bail 3 --coverage',
    'jest --bail 1',
    'vitest run --bail=1',
  ]) {
    assert.equal(classifyTestCommandScope(cmd), 'full', cmd);
  }
});
