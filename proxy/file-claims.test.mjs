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

test('runtime evidence corroborates a claim, but never contradicts one on its own (#553 review)', () => {
  const text = 'Updated `src/app.js`.';
  // The review's case: a native Edit wrote src/app.js (no exec, so no target)
  // and a Bash call wrote a cache file (targets). Judging the claim on those
  // targets alone would flag an edit that really happened.
  const bashTargets = [{ target_role: 'write', observed_path: 'node_modules/.cache/x', outcome: 'succeeded' }];
  assert.deepEqual(checkFileClaims(text, [bashTargets]), []);
  // Same evidence, and the claim points at a file nothing wrote: still nothing
  // to contradict it, because no snapshot was taken.
  assert.deepEqual(checkFileClaims('Updated `src/ghost.js`.', [bashTargets]), []);

  // A matching runtime target *does* corroborate, which clears a claim the
  // snapshots would otherwise have flagged.
  const snap = { changes: [{ path: 'src/other.js' }] };
  const target = [{ target_role: 'write', observed_path: 'src/app.js', outcome: 'succeeded' }];
  assert.deepEqual(checkFileClaims(text, [snap]), [{ path: 'src/app.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims(text, [snap, target]), []);
});

test("a native file tool's own path corroborates a claim, like a runtime write", () => {
  const text = 'Updated `src/app.js`.';
  // An Edit call carries the path it wrote; there is no exec to attribute.
  assert.deepEqual(checkFileClaims(text, [{ path: 'src/app.js' }]), []);
  // A different file does not corroborate, and with no snapshot it does not
  // contradict either — it simply is not evidence about this claim.
  assert.deepEqual(checkFileClaims(text, [{ path: 'src/other.js' }]), []);
  // Resolution still works: the call may name a relative path.
  assert.deepEqual(checkFileClaims('Updated `src/app.ts`.', [{ path: '/work/src/app.ts' }]), []);
});

test('only a snapshot contradicts, so a failed or deleted operation proves nothing either way', () => {
  const failed = [{ target_role: 'write', observed_path: 'src/app.js', outcome: 'failed' }];
  const deleted = [{ target_role: 'delete', observed_path: 'src/app.js', outcome: 'succeeded' }];
  // No snapshot: nothing to contradict with, and these do not corroborate.
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', failed), []);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', deleted), []);
  // With a snapshot that does not list it, the claim is flagged as before.
  const snap = { changes: [{ path: 'src/other.js' }] };
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', [snap, failed]),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', [snap, deleted]),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
});

test('observedSnapshots counts snapshots only, never target lists', () => {
  // The review asked for this: known.length used to count target lists as
  // snapshots, so the number reported was wrong.
  const evidence = [
    { changes: [{ path: 'src/a.js' }] },
    { target_role: 'write', observed_path: 'src/b.js', outcome: 'succeeded' },
    { path: 'src/c.js' },
  ];
  const [warning] = checkFileClaims('Updated `src/zzz.js`.', evidence);
  assert.equal(warning.observedSnapshots, 1);
});
