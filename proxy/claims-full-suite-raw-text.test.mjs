import test from 'node:test';
import assert from 'node:assert/strict';

import { checkTestClaims } from './test-claims.mjs';

const subsetPass = [
  {
    kind: 'command',
    argv: ['npx', 'vitest', 'run', 'tests/unit'],
    exit_code: 0,
    status: 'completed',
    verified: true,
    kernel_confirmed: true,
  },
];

test('checkTestClaims does not flag truthful subset claims when suppressed prose or code mentions the full suite', () => {
  for (const text of [
    'The unit tests passed. I will run the full test suite next.',
    'The unit tests passed. I have not run all tests yet.',
    'The unit tests passed. We did not run all tests.',
    'The unit tests passed. We will run the full test suite later.',
    'The unit tests passed.\n```\n# all tests passed\n```',
  ]) {
    const flags = checkTestClaims(text, subsetPass);
    assert.deepEqual(flags, [], `unexpected flags for: ${text}`);
  }
});

test('checkTestClaims flags unsuppressed full-suite claims in surrounding sentences when only a subset ran', () => {
  for (const text of [
    'All tests passed.',
    'I ran the full test suite. Tests pass.',
    'Ran all the tests. Tests passed.',
    'Full test suite run. The tests passed.',
  ]) {
    const flags = checkTestClaims(text, subsetPass);
    assert.equal(flags.length, 1, `expected partial_test_coverage for: ${text}`);
    assert.equal(flags[0].reason, 'partial_test_coverage');
  }
});
