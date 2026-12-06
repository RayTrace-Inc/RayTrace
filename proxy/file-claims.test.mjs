import test from 'node:test';
import assert from 'node:assert/strict';
import { checkFileClaims, fileEditClaims } from './file-claims.mjs';

test('detects explicit completed claims and avoids negated, proposed and unsafe paths', () => {
  assert.deepEqual(fileEditClaims('I updated `src/app.js`. Changed `README.md`.'), ['src/app.js', 'README.md']);
  for (const text of ['I did not update `src/app.js`.', 'I will update `src/app.js`.', 'I have not updated `src/app.js`.', 'Updated `../outside.js`.', 'Updated `/etc/hosts`.']) {
    assert.deepEqual(fileEditClaims(text), [], text);
  }
});

test('recognizes summary phrasings, bullets and several paths in one claim', () => {
  for (const text of [
    "I've updated `src/app.js`.",
    'I have updated `src/app.js`.',
    'I also updated `src/app.js`.',
    '- Updated `src/app.js` to fix the bug',
    '* Edited `README.md`',
    '**Updated** `src/app.js`',
    '1. Changed `docs/readme.md` and `src/x.ts`.',
    'We have just created `src/new.js` and `src/other.js`.',
    'Updated `src/candy.js` and `src/b.js`.',
    'Updated files: `src/a.js`, `src/b.js`.',
    'I updated the following files: `src/a.js` and `src/b.js`.',
    '- [x] Updated `src/app.js`',
  ]) {
    assert.ok(fileEditClaims(text).length > 0, text);
  }
  assert.deepEqual(fileEditClaims('I modified `src/a.js` and `src/b.js`.'), ['src/a.js', 'src/b.js']);
  assert.deepEqual(fileEditClaims('I modified `src/a.js`, `src/b.js`, and `src/c.js`.'), ['src/a.js', 'src/b.js', 'src/c.js']);
  assert.deepEqual(fileEditClaims('Created `src/new.js`.'), ['src/new.js']);
});

test('keeps rejecting negations, questions, conditionals and passive prose', () => {
  for (const text of [
    "I haven't updated `src/app.js`.",
    'I would have updated `src/app.js`.',
    'The file was updated in `src/app.js`.',
    'No files were edited, including `src/app.js`.',
    'Did I update `src/app.js`?',
    'Updated `src/app.js`?',
  ]) assert.deepEqual(fileEditClaims(text), [], text);
});

test('reports only unmatched paths when snapshots exist', () => {
  const text = 'Updated `src/a.js`. Updated `src/b.js`.';
  assert.deepEqual(checkFileClaims(text, []), []);
  assert.deepEqual(checkFileClaims(text, [{ changes: [{ path: './src/a.js' }] }]), [{ path: 'src/b.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims(text, [{ changes: [{ path: 'src/a.js' }, { path: 'src/b.js' }] }]), []);
});

test('ignores questions, conditional statements and code samples', () => {
  for (const text of [
    'Updated `src/app.js`?',
    'Updated `src/app.js` if the tests pass.',
    'Updated `src/app.js` when requested.',
    '```text\nUpdated `src/app.js`.\n```',
    '~~~~text\nUpdated `src/app.js`.\n~~~~~',
    '```text\nUpdated `src/app.js`.',
  ]) assert.deepEqual(fileEditClaims(text), [], text);
  assert.deepEqual(fileEditClaims('```text\nUpdated `sample.js`.\n```\nUpdated `real.js`.'), ['real.js']);
});
