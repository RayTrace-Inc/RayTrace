import test from 'node:test';
import assert from 'node:assert/strict';

import { extractCommandTargets } from '../src/file-policy.mjs';

test('extractCommandTargets extracts sort -o, glued -o, and --output= targets as write', () => {
  assert.deepEqual(extractCommandTargets('sort -o sorted.txt .env'), [
    { path: 'sorted.txt', operation: 'write', fromCommand: true },
    { path: '.env', operation: 'access', fromCommand: true },
  ]);

  assert.deepEqual(extractCommandTargets('sort -uosorted.txt .env'), [
    { path: 'sorted.txt', operation: 'write', fromCommand: true },
    { path: '.env', operation: 'access', fromCommand: true },
  ]);

  assert.deepEqual(extractCommandTargets('sort --output=./sorted.txt .env'), [
    { path: './sorted.txt', operation: 'write', fromCommand: true },
    { path: '.env', operation: 'access', fromCommand: true },
  ]);
});
