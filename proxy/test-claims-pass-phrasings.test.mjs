// Common affirmative test-pass phrasings ("All tests passing.", "The tests
// now pass.", "The test suite is passing.", "The test suite is green.",
// "Tests succeed.") must be extracted while keeping existing negation,
// question, and conditional guards intact.

import test from 'node:test';
import assert from 'node:assert/strict';

import { checkTestClaims, extractTestClaims } from './test-claims.mjs';

test('extractTestClaims recognizes common passing/green/now-pass phrasings', () => {
  for (const msg of [
    'All tests passing.',
    'Tests passing.',
    'Done. All tests passing.',
    'All tests passing, lint clean.',
    'The tests now pass.',
    'The test suite is passing.',
    'The test suite is green.',
    'Tests succeed.',
  ]) {
    assert.ok(extractTestClaims(msg).length >= 1, `missed claim: ${msg}`);
  }
});

test('negated, conditional, future, and non-claim "passing" phrasings stay ignored', () => {
  for (const msg of [
    'The test suite is not green yet.',
    'If the test suite is green, we can merge.',
    'Are all tests passing?',
    'We will make sure the tests now pass.',
    'We need all tests passing before merge.',
    'The goal is all tests passing.',
    'Wait for all tests passing before you deploy.',
    'The tests passing is a requirement.',
  ]) {
    assert.deepEqual(extractTestClaims(msg), [], `false positive: ${msg}`);
  }
});

test('checkTestClaims flags unverified "The test suite is green." when no test ran', () => {
  const flags = checkTestClaims('The test suite is green.', [{ proposed: 'npm run lint', exit_code: 0, verified: true }]);
  assert.equal(flags.length, 1);
  assert.equal(flags[0].reason, 'no_test_run');
});
