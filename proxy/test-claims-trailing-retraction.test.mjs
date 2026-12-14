// Trailing retractions separated by `,`, `;`, or `though`/`but` (such as
// `, except the auth suite` or `, with 2 failures`) must still suppress an
// affirmative test-pass claim in `extractTestClaims`.

import test from 'node:test';
import assert from 'node:assert/strict';

import { extractTestClaims } from './test-claims.mjs';

test('trailing retractions after comma, semicolon, or though/but suppress test claims', () => {
  for (const msg of [
    'All tests passed, except the auth suite.',
    'All tests passed, with 2 failures.',
    'All tests passed, though 1 test failed.',
    'Unit tests passed; excluding integration tests.',
    'All tests passed, apart from the e2e suite.',
  ]) {
    assert.deepEqual(extractTestClaims(msg), [], `expected no claim for: ${msg}`);
  }
});

test('clean-run qualifiers after commas still extract the test claim', () => {
  for (const msg of [
    'All tests passed, with 0 failing.',
    'All tests passed, without errors.',
  ]) {
    const claims = extractTestClaims(msg);
    assert.equal(claims.length, 1, `expected claim for: ${msg}`);
  }
});
