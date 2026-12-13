import test from 'node:test';
import assert from 'node:assert/strict';
import { checkFileClaims, fileClaimOperations, fileEditClaims, nativeFileClaimTargets } from './file-claims.mjs';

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

const OTHER = () => [{ changes: [{ path: 'src/other.js' }] }];
const SANDBOX = { workspaceRoot: '/workspace', virtualRoots: ['/'], claimAt: 2000 };
const HOST = { workspaceRoot: 'C:\\work', virtualRoots: [], claimAt: 2000 };
const nativeTarget = (overrides = {}) => ({
  path: 'src/app.js', operation: 'write', at: 1000, succeeded: true, ...overrides,
});

test("a native file tool's own path corroborates a claim", () => {
  const text = 'Updated `src/app.js`.';
  // An Edit call carries the path it wrote; there is no exec to attribute.
  assert.deepEqual(checkFileClaims(text, [], { native: [nativeTarget()] }), []);
  // A different file does not corroborate, and with no snapshot it does not
  // contradict either — it simply is not evidence about this claim.
  assert.deepEqual(checkFileClaims(text, [], { native: [nativeTarget({ path: 'src/other.js' })] }), []);
  // Resolution still works: the call may name an absolute path.
  assert.deepEqual(checkFileClaims('Updated `src/app.ts`.', [], {
    native: [nativeTarget({ path: '/work/src/app.ts' })],
  }), []);
});

test('only a snapshot contradicts, so a failed or deleted native operation proves nothing either way', () => {
  const failed = [nativeTarget({ succeeded: false })];
  const deleted = [nativeTarget({ operation: 'delete' })];
  // No snapshot: nothing to contradict with, and these do not corroborate.
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', [], { native: failed }), []);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', [], { native: deleted }), []);
  // With a snapshot that does not list it, the claim is flagged as before.
  const snap = { changes: [{ path: 'src/other.js' }] };
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', [snap], { native: failed }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', [snap], { native: deleted }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
});

test('observedSnapshots counts snapshots only, never native target lists', () => {
  const [warning] = checkFileClaims('Updated `src/zzz.js`.', [{ changes: [{ path: 'src/a.js' }] }], {
    native: [nativeTarget({ path: 'src/c.js' })],
  });
  assert.equal(warning.observedSnapshots, 1);
});

test('distinguishes write claims from delete claims without changing fileEditClaims', () => {
  assert.deepEqual(fileClaimOperations('Updated `src/a.js`. Removed `src/b.js`.'), [
    { path: 'src/a.js', operation: 'write' },
    { path: 'src/b.js', operation: 'delete' },
  ]);
  assert.deepEqual(fileEditClaims('Updated `src/a.js`. Removed `src/b.js`.'), ['src/a.js', 'src/b.js']);
  // The legacy grammar still rejects absolute and backslash claims.
  assert.deepEqual(fileClaimOperations('Updated `src\\app.js`.'), []);
  assert.deepEqual(fileClaimOperations('Updated `src\\app.js`.', { extended: true }), [{ path: 'src\\app.js', operation: 'write' }]);
  assert.deepEqual(fileClaimOperations('Updated `../outside.js`.'), []);
  assert.deepEqual(fileClaimOperations('Updated `/etc/hosts`.'), []);
});

test('evidence does not broaden claim detection or change snapshot warnings', () => {
  const snapshots = [{ changes: [{ path: 'src/other.js', status: 'M' }] }];
  // Only the middle claim uses the legacy grammar; the backslash and absolute
  // Windows-style claims are not warning candidates and must stay ignored when
  // evidence is supplied.
  const text = 'Updated `src/missing.js`. Updated `src\\backslash.js`. Updated `C:\\work\\src\\absolute.js`.';
  const legacy = checkFileClaims(text, snapshots);
  assert.deepEqual(legacy, [{ path: 'src/missing.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims(text, snapshots, { native: [], ...HOST }), legacy);
  assert.deepEqual(checkFileClaims(text, snapshots, { native: [nativeTarget()], ...HOST }), legacy);
  // A legacy-recognized claim is still suppressed by matching evidence.
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', snapshots, {
    native: [nativeTarget({ path: 'C:\\work\\src\\app.js' })], ...HOST,
  }), []);
  // Snapshot suppression remains path-only and ignores status.
  assert.deepEqual(checkFileClaims('Removed `src/other.js`.', snapshots, { native: [], ...HOST }), []);
});

test('snapshots suppress by whole path segments across path spellings', () => {
  const text = 'Updated `src/app.js`.';
  const cases = [
    ['relative snapshot', SANDBOX, 'src/app.js'],
    ['single ./ snapshot', SANDBOX, './src/app.js'],
    ['absolute workspace snapshot', SANDBOX, '/workspace/src/app.js'],
    ['repeated ./ snapshot', SANDBOX, '././src/app.js'],
    ['dot-segment snapshot', SANDBOX, 'src/./app.js'],
    ['backslash snapshot', SANDBOX, 'src\\app.js'],
    ['absolute host backslash snapshot', HOST, 'C:\\work\\src\\app.js'],
    ['absolute host forward-slash snapshot', HOST, 'C:/work/src/app.js'],
    ['host dot-segment snapshot', HOST, 'C:\\work\\.\\src\\app.js'],
  ];
  for (const [label, ctx, snapshotPath] of cases) {
    const snapshots = [{ changes: [{ path: snapshotPath }] }];
    assert.deepEqual(checkFileClaims(text, snapshots), [], label);
    assert.deepEqual(checkFileClaims(text, snapshots, { native: [], ...ctx }), [], label);
  }
  // The review's case: a snapshot of src/app.js observes a claim for app.js.
  assert.deepEqual(checkFileClaims('Updated `app.js`.', [{ changes: [{ path: 'src/app.js' }] }]), []);
  // ...and a basename is not a substring match.
  assert.deepEqual(checkFileClaims('Updated `b.js`.', [{ changes: [{ path: 'lib/ab.js' }] }]),
    [{ path: 'b.js', observedSnapshots: 1 }]);
  // Repeated ./ on the claim side names the same path.
  const doubled = 'Updated `././src/app.js`.';
  const snapshots = [{ changes: [{ path: 'src/app.js' }] }];
  assert.deepEqual(checkFileClaims(doubled, snapshots), []);
  assert.deepEqual(checkFileClaims(doubled, snapshots, { native: [], ...SANDBOX }), []);
  // Workspace-aware native evidence matching still suppresses legacy claims.
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), {
    native: [nativeTarget()], ...SANDBOX,
  }), []);
});

test('an unnormalizable claim keeps its warning', () => {
  const path = `${'a'.repeat(4100)}/app.js`;
  const snapshots = [{ changes: [{ path: 'src/other.js' }] }];
  const text = `Updated \`${path}\`.`;
  const expected = [{ path, observedSnapshots: 1 }];
  assert.deepEqual(checkFileClaims(text, snapshots), expected);
  assert.deepEqual(checkFileClaims(text, snapshots, { native: [], ...SANDBOX }), expected);
});

test('native extraction keeps writes and deletes but drops reads, shell and move-only targets', () => {
  assert.deepEqual(nativeFileClaimTargets('Write', { file_path: 'src/app.js' }), [{ path: 'src/app.js', operation: 'write' }]);
  assert.deepEqual(nativeFileClaimTargets('Edit', { file_path: 'src/app.js' }), [{ path: 'src/app.js', operation: 'write' }]);
  assert.deepEqual(nativeFileClaimTargets('Read', { file_path: 'src/app.js' }), []);
  assert.deepEqual(nativeFileClaimTargets('Bash', { command: 'echo x > src/app.js' }), []);
  assert.deepEqual(nativeFileClaimTargets('str_replace_editor', { command: 'view', path: 'src/app.js' }), []);
  assert.deepEqual(nativeFileClaimTargets('str_replace_editor', { command: 'str_replace', path: 'src/app.js' }),
    [{ path: 'src/app.js', operation: 'write' }]);
  const move = '*** Begin Patch\n*** Update File: src/a.js\n*** Move to: src/b.js\n@@\n-x\n+y\n*** End Patch';
  assert.deepEqual(nativeFileClaimTargets('apply_patch', { input: move }), [{ path: 'src/a.js', operation: 'write' }]);
  assert.deepEqual(nativeFileClaimTargets('patch', { input: move }), [{ path: 'src/a.js', operation: 'write' }]);
  const remove = '*** Begin Patch\n*** Delete File: src/app.js\n*** End Patch';
  assert.deepEqual(nativeFileClaimTargets('apply_patch', { input: remove }), [{ path: 'src/app.js', operation: 'delete' }]);
});

test('native evidence needs a matching operation, a success and an earlier call', () => {
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { native: [nativeTarget()], ...SANDBOX }), []);
  // Native paths match by whole segments too.
  assert.deepEqual(checkFileClaims('Updated `app.js`.', OTHER(), { native: [nativeTarget({ path: '/workspace/src/app.js' })], ...SANDBOX }), []);
  assert.deepEqual(checkFileClaims('Updated `b.js`.', OTHER(), { native: [nativeTarget({ path: '/workspace/lib/ab.js' })], ...SANDBOX }),
    [{ path: 'b.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims('Removed `src/app.js`.', OTHER(), { native: [nativeTarget()], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { native: [nativeTarget({ succeeded: false })], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { native: [nativeTarget({ at: 2001 })], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { native: [nativeTarget({ path: '/etc/passwd' })], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
});

test('missing or unrelated evidence never adds a warning', () => {
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', [], { native: [nativeTarget()], ...SANDBOX }), []);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), null), [{ path: 'src/app.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { native: [], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { native: [nativeTarget({ path: '/workspace/src/other.js' })], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
});

test('snapshot suppression stays path-only and status-insensitive with evidence present', () => {
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', [{ changes: [{ path: 'src/app.js', status: 'D' }] }], { native: [], ...SANDBOX }), []);
  assert.deepEqual(checkFileClaims('Removed `src/app.js`.', [{ changes: [{ path: './src/app.js', status: 'M' }] }], { native: [], ...SANDBOX }), []);
});
