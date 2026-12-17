import test from 'node:test';
import assert from 'node:assert/strict';

import { checkTestClaims, extractTestClaims } from './test-claims.mjs';

test('checkTestClaims still flags test_failed when pass claim follows "the failing test"', () => {
  const calls = [{ proposed: 'npm test', exit_code: 1, status: 'failed', verified: true }];
  for (const text of [
    'Fixed the failing test and all tests passed.',
    'Resolved the broken tests so all tests passed.',
  ]) {
    const flags = checkTestClaims(text, calls);
    assert.equal(flags.length, 1, text);
    assert.equal(flags[0].reason, 'test_failed', text);
  }
});

test('actual negations around failing tests remain suppressed', () => {
  for (const text of [
    'Failed to get the tests passing.',
    'The failing test did not pass.',
    'We could not fix the failing test and tests failed.',
  ]) {
    assert.deepEqual(extractTestClaims(text), [], text);
  }
});
