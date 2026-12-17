import test from 'node:test';
import assert from 'node:assert/strict';
import { fileEditClaims, checkFileClaims } from './file-claims.mjs';

test('fileEditClaims handles inline code identifiers, wrapped conditionals, and counterfactuals', () => {
  assert.deepEqual(fileEditClaims('I updated `src/app.js` (see `plan.md`).'), ['src/app.js']);
  assert.deepEqual(fileEditClaims('Fixed `src/parser.js` for the `when` branch.'), ['src/parser.js']);
  assert.deepEqual(fileEditClaims('I updated `src/app.js`\nif the tests pass.'), []);
  assert.deepEqual(fileEditClaims("I'd have updated `src/app.js`, but it was locked."), []);
});

test('checkFileClaims corroborates claims against Windows backslash paths', () => {
  const uncorroborated = checkFileClaims('Updated `src/app.ts`.', [
    { changes: [{ path: 'other.js' }] },
    { path: 'C:\\work\\src\\app.ts' },
  ]);
  assert.deepEqual(uncorroborated, []);
});
