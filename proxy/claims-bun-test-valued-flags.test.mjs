import test from 'node:test';
import assert from 'node:assert/strict';

import { classifyTestCommandScope } from './test-claims.mjs';

test('classifyTestCommandScope keeps full bun test runs with valued flags classified as full', () => {
  for (const cmd of [
    'bun test',
    'bun test --timeout 5000',
    'bun test --bail 1',
    'bun test --rerun-each 3',
    'bun test --coverage-reporter lcov',
    'bun test --preload ./setup.ts',
  ]) {
    assert.equal(classifyTestCommandScope(cmd), 'full', cmd);
  }
});

test('classifyTestCommandScope still classifies bun test filters and file paths as subset', () => {
  for (const cmd of [
    'bun test src/auth.test.ts',
    'bun test -t auth',
    'bun test --timeout 5000 src/auth.test.ts',
    'bun test --dots src/auth.test.ts',
    'bun test --bail src/auth.test.ts',
  ]) {
    assert.equal(classifyTestCommandScope(cmd), 'subset', cmd);
  }
});
