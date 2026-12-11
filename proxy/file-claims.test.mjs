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

test('runtime file-operation evidence corroborates a file claim when no snapshot was taken (#553)', () => {
  const text = 'Updated `src/app.js`.';
  // A target the kernel saw the write complete on is evidence the file changed,
  // even with no workspace snapshot for that call.
  const written = [{ id: 1, target_role: 'write', supplied_path: 'src/app.js', observed_path: 'src/app.js', outcome: 'succeeded' }];
  assert.deepEqual(checkFileClaims(text, written), []);

  // Path resolution: the call may name a relative file the target reports by
  // its resolved path, and either form has to count.
  const resolved = [{ target_role: 'write', supplied_path: 'app.ts', observed_path: '/work/src/app.ts', outcome: 'succeeded' }];
  assert.deepEqual(checkFileClaims('Updated `src/app.ts`.', resolved), []);

  // A claim about a file nothing wrote stays unverified even though other
  // runtime evidence exists.
  assert.deepEqual(checkFileClaims('Updated `src/other.js`.', written), [{ path: 'src/other.js', observedSnapshots: 1 }]);
});

test('a failed or deleted file operation is not evidence of an edit', () => {
  // The syscall was attempted and did not succeed: the file was not written.
  const failed = [{ target_role: 'write', observed_path: 'src/app.js', outcome: 'failed' }];
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', failed), [{ path: 'src/app.js', observedSnapshots: 1 }]);
  // A delete is not an edit, so the same claim is still unverified.
  const deleted = [{ target_role: 'delete', observed_path: 'src/app.js', outcome: 'succeeded' }];
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', deleted), [{ path: 'src/app.js', observedSnapshots: 1 }]);
});

test('snapshots and runtime evidence can be mixed, and either one clears a claim', () => {
  const mixed = [
    { changes: [{ path: 'src/a.js' }] },
    { target_role: 'write', observed_path: 'src/b.js', outcome: 'succeeded' },
  ];
  assert.deepEqual(checkFileClaims('Updated `src/a.js`. Updated `src/b.js`.', mixed), []);
  assert.deepEqual(checkFileClaims('Updated `src/c.js`.', mixed), [{ path: 'src/c.js', observedSnapshots: 2 }]);
  // Nothing observed at all still means "unverified", never a false claim.
  assert.deepEqual(checkFileClaims('Updated `src/a.js`.', []), []);
});
