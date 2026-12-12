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

const writeTarget = (overrides = {}) => ({
  target_role: 'target', syscall_name: 'creat', observed_path: 'src/app.js',
  supplied_path: null, base_path: null, resolution_status: 'runtime_resolved',
  outcome: 'succeeded', exit_received_at_ms: 1000, ...overrides,
});

test('runtime evidence corroborates a claim, but never contradicts one on its own (#553 review)', () => {
  const text = 'Updated `src/app.js`.';
  // The review's case: a native Edit wrote src/app.js (no exec, so no target)
  // and a Bash call wrote a cache file (targets). Judging the claim on those
  // targets alone would flag an edit that really happened.
  const bashTargets = [writeTarget({ observed_path: 'node_modules/.cache/x' })];
  assert.deepEqual(checkFileClaims(text, [], { runtime: bashTargets }), []);
  // Same evidence, and the claim points at a file nothing wrote: still nothing
  // to contradict it, because no snapshot was taken.
  assert.deepEqual(checkFileClaims('Updated `src/ghost.js`.', [], { runtime: bashTargets }), []);

  // A matching runtime target *does* corroborate, which clears a claim the
  // snapshots would otherwise have flagged.
  const snap = { changes: [{ path: 'src/other.js' }] };
  assert.deepEqual(checkFileClaims(text, [snap]), [{ path: 'src/app.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims(text, [snap], { runtime: [writeTarget()], ...SANDBOX }), []);
});

test("a native file tool's own path corroborates a claim, like a runtime write", () => {
  const text = 'Updated `src/app.js`.';
  // An Edit call carries the path it wrote; there is no exec to attribute.
  assert.deepEqual(checkFileClaims(text, [], {
    native: [{ path: 'src/app.js', operation: 'write', at: 1000, succeeded: true }],
  }), []);
  // A different file does not corroborate, and with no snapshot it does not
  // contradict either — it simply is not evidence about this claim.
  assert.deepEqual(checkFileClaims(text, [], {
    native: [{ path: 'src/other.js', operation: 'write', at: 1000, succeeded: true }],
  }), []);
  // Resolution still works: the call may name an absolute path.
  assert.deepEqual(checkFileClaims('Updated `src/app.ts`.', [], {
    native: [{ path: '/work/src/app.ts', operation: 'write', at: 1000, succeeded: true }],
  }), []);
});

test('only a snapshot contradicts, so a failed or deleted operation proves nothing either way', () => {
  const failed = [writeTarget({ outcome: 'failed' })];
  const deleted = [writeTarget({ syscall_name: 'unlink' })];
  // No snapshot: nothing to contradict with, and these do not corroborate.
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', [], { runtime: failed }), []);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', [], { runtime: deleted }), []);
  // With a snapshot that does not list it, the claim is flagged as before.
  const snap = { changes: [{ path: 'src/other.js' }] };
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', [snap], { runtime: failed }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', [snap], { runtime: deleted }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
});

test('observedSnapshots counts snapshots only, never target lists', () => {
  // The review asked for this: known.length used to count target lists as
  // snapshots, so the number reported was wrong.
  const [warning] = checkFileClaims('Updated `src/zzz.js`.', [{ changes: [{ path: 'src/a.js' }] }], {
    runtime: [writeTarget({ observed_path: 'src/b.js' })],
    native: [{ path: 'src/c.js', operation: 'write', at: 1000, succeeded: true }],
  });
  assert.equal(warning.observedSnapshots, 1);
});

const OTHER = () => [{ changes: [{ path: 'src/other.js' }] }];
const SANDBOX = { workspaceRoot: '/workspace', virtualRoots: ['/'], claimAt: 2000 };
const HOST = { workspaceRoot: 'C:\\work', virtualRoots: [], claimAt: 2000 };
const runtimeTarget = (overrides = {}) => ({
  target_role: 'target', syscall_name: 'creat', observed_path: '/workspace/src/app.js',
  supplied_path: null, base_path: null, resolution_status: 'runtime_resolved',
  outcome: 'succeeded', exit_received_at_ms: 1000, ...overrides,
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

test('runtime evidence corroborates only a matching write or delete operation', () => {
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { runtime: [runtimeTarget()], ...SANDBOX }), []);
  assert.deepEqual(checkFileClaims('Removed `src/app.js`.', OTHER(), { runtime: [runtimeTarget()], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims('Removed `src/app.js`.', OTHER(), { runtime: [runtimeTarget({ syscall_name: 'unlink' })], ...SANDBOX }), []);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { runtime: [runtimeTarget({ syscall_name: 'unlink' })], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
});

test('runtime evidence ignores other syscalls, roles and outcomes', () => {
  const ignored = [
    runtimeTarget({ syscall_name: 'openat' }),
    runtimeTarget({ syscall_name: 'open' }),
    runtimeTarget({ syscall_name: 'rename' }),
    runtimeTarget({ syscall_name: 'mkdir' }),
    runtimeTarget({ syscall_name: 'chmod' }),
    runtimeTarget({ target_role: 'source' }),
    runtimeTarget({ target_role: 'destination' }),
    runtimeTarget({ target_role: 'replaced_destination' }),
    runtimeTarget({ outcome: 'failed' }),
    runtimeTarget({ outcome: 'unknown' }),
    runtimeTarget({ resolution_status: 'unresolved', observed_path: null }),
  ];
  for (const target of ignored) {
    assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { runtime: [target], ...SANDBOX }),
      [{ path: 'src/app.js', observedSnapshots: 1 }], JSON.stringify(target));
  }
});

test('openat write intent comes from the recorded flags, not the syscall name', () => {
  // The collector records the raw open flags. 577 is O_WRONLY|O_CREAT|O_TRUNC
  // (`printf 'test' > output.txt`), 1089 adds O_APPEND (`echo >>`), and 193 is
  // O_WRONLY|O_CREAT|O_EXCL (`cp` to a new destination).
  const open = (flags, overrides = {}) => runtimeTarget({
    syscall_name: 'openat',
    arguments_json: JSON.stringify({ dirfd: -100, fd_path: '/workspace', pathname: 'src/app.js', flags, mode: 438 }),
    ...overrides,
  });
  for (const flags of [577, 1089, 193]) {
    assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { runtime: [open(flags)], ...SANDBOX }), [], String(flags));
  }
  // O_RDONLY is a read: the kernel opening the name is not a write.
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { runtime: [open(0)], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
  // Missing flags are not a write either; the reader must not guess.
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), {
    runtime: [runtimeTarget({ syscall_name: 'openat' })], ...SANDBOX,
  }), [{ path: 'src/app.js', observedSnapshots: 1 }]);
});

test('a rename source is a delete and its destination is a write', () => {
  const rename = (role, overrides = {}) => runtimeTarget({
    syscall_name: 'renameat2', target_role: role, observed_path: '/workspace/src/app.js', ...overrides,
  });
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { runtime: [rename('destination')], ...SANDBOX }), []);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { runtime: [rename('replaced_destination')], ...SANDBOX }), []);
  assert.deepEqual(checkFileClaims('Removed `src/app.js`.', OTHER(), { runtime: [rename('source')], ...SANDBOX }), []);
  // The opposite operation on the same call is not corroboration.
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { runtime: [rename('source')], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims('Removed `src/app.js`.', OTHER(), { runtime: [rename('destination')], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
});

test('runtime evidence must carry an exit time at or before the claim', () => {
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { runtime: [runtimeTarget({ exit_received_at_ms: 2000 })], ...SANDBOX }), []);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { runtime: [runtimeTarget({ exit_received_at_ms: 2001 })], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { runtime: [runtimeTarget({ exit_received_at_ms: null })], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
});

test('matches workspace paths by whole segments and rejects escapes', () => {
  // Only claim forms the legacy grammar recognizes are warning candidates;
  // extended claim forms are covered by the evidence-compatibility test below.
  for (const claim of ['src/app.js', './src/app.js', 'app.js']) {
    assert.deepEqual(checkFileClaims(`Updated \`${claim}\`.`, OTHER(), { runtime: [runtimeTarget()], ...SANDBOX }), [], claim);
  }
  // Whole segments, not substrings: another directory is a different file.
  assert.deepEqual(checkFileClaims('Updated `src/other/app.js`.', OTHER(), { runtime: [runtimeTarget()], ...SANDBOX }),
    [{ path: 'src/other/app.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims('Updated `b.js`.', OTHER(), {
    runtime: [runtimeTarget({ observed_path: '/workspace/lib/ab.js' })], ...SANDBOX,
  }), [{ path: 'b.js', observedSnapshots: 1 }]);
  // A claim or target outside the workspace never corroborates and never warns.
  assert.deepEqual(checkFileClaims('Updated `../outside.js`.', OTHER(), { runtime: [], ...SANDBOX }), []);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { runtime: [runtimeTarget({ observed_path: '/etc/passwd' })], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
});

test('evidence does not broaden claim detection or change snapshot warnings', () => {
  const snapshots = [{ changes: [{ path: 'src/other.js', status: 'M' }] }];
  // Only the middle claim uses the legacy grammar; the backslash and absolute
  // Windows-style claims are not warning candidates and must stay ignored when
  // evidence is supplied.
  const text = 'Updated `src/missing.js`. Updated `src\\backslash.js`. Updated `C:\\work\\src\\absolute.js`.';
  const legacy = checkFileClaims(text, snapshots);
  assert.deepEqual(legacy, [{ path: 'src/missing.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims(text, snapshots, { runtime: [], native: [], ...HOST }), legacy);
  assert.deepEqual(checkFileClaims(text, snapshots, { runtime: [runtimeTarget()], native: [], ...HOST }), legacy);
  // A legacy-recognized claim is still suppressed by matching evidence.
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', snapshots, {
    runtime: [runtimeTarget({ observed_path: 'C:\\work\\src\\app.js' })], native: [], ...HOST,
  }), []);
  // Snapshot suppression remains path-only and ignores status.
  assert.deepEqual(checkFileClaims('Removed `src/other.js`.', snapshots, { runtime: [], native: [], ...HOST }), []);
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
    assert.deepEqual(checkFileClaims(text, snapshots, { runtime: [], native: [], ...ctx }), [], label);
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
  assert.deepEqual(checkFileClaims(doubled, snapshots, { runtime: [], native: [], ...SANDBOX }), []);
  // Workspace-aware evidence matching still suppresses legacy-recognized claims.
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { runtime: [runtimeTarget()], ...SANDBOX }), []);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), {
    native: [{ path: 'src/app.js', operation: 'write', at: 1000, succeeded: true }], ...SANDBOX,
  }), []);
});

test('an unnormalizable claim keeps its warning', () => {
  const path = `${'a'.repeat(4100)}/app.js`;
  const snapshots = [{ changes: [{ path: 'src/other.js' }] }];
  const text = `Updated \`${path}\`.`;
  const expected = [{ path, observedSnapshots: 1 }];
  assert.deepEqual(checkFileClaims(text, snapshots), expected);
  assert.deepEqual(checkFileClaims(text, snapshots, { runtime: [], native: [], ...SANDBOX }), expected);
});

test('accepts supplied_only only with an in-workspace absolute base', () => {
  const supplied = (overrides = {}) => runtimeTarget({
    syscall_name: 'unlink', observed_path: null, supplied_path: 'src/app.js',
    base_path: '/workspace', resolution_status: 'supplied_only', ...overrides,
  });
  assert.deepEqual(checkFileClaims('Removed `src/app.js`.', OTHER(), { runtime: [supplied()], ...SANDBOX }), []);
  assert.deepEqual(checkFileClaims('Removed `src/app.js`.', OTHER(), { runtime: [supplied({ base_path: null })], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims('Removed `src/app.js`.', OTHER(), { runtime: [supplied({ base_path: 'tmp' })], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims('Removed `src/app.js`.', OTHER(), { runtime: [supplied({ base_path: '/tmp' })], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
  // An observed path wins over a supplied one that says something else.
  assert.deepEqual(checkFileClaims('Removed `src/app.js`.', OTHER(), {
    runtime: [supplied({ observed_path: '/workspace/src/other.js' })], ...SANDBOX,
  }), [{ path: 'src/app.js', observedSnapshots: 1 }]);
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
  const native = (overrides = {}) => ({ path: 'src/app.js', operation: 'write', at: 1000, succeeded: true, ...overrides });
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { native: [native()], ...SANDBOX }), []);
  // Native paths match by whole segments too.
  assert.deepEqual(checkFileClaims('Updated `app.js`.', OTHER(), { native: [native({ path: '/workspace/src/app.js' })], ...SANDBOX }), []);
  assert.deepEqual(checkFileClaims('Updated `b.js`.', OTHER(), { native: [native({ path: '/workspace/lib/ab.js' })], ...SANDBOX }),
    [{ path: 'b.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims('Removed `src/app.js`.', OTHER(), { native: [native()], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { native: [native({ succeeded: false })], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { native: [native({ at: 2001 })], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { native: [native({ path: '/etc/passwd' })], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
});

test('missing or unrelated evidence never adds a warning', () => {
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', [], { runtime: [runtimeTarget()], ...SANDBOX }), []);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), null), [{ path: 'src/app.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { runtime: [], native: [], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', OTHER(), { runtime: [runtimeTarget({ observed_path: '/workspace/src/other.js' })], ...SANDBOX }),
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
});

test('snapshot suppression stays path-only and status-insensitive with evidence present', () => {
  assert.deepEqual(checkFileClaims('Updated `src/app.js`.', [{ changes: [{ path: 'src/app.js', status: 'D' }] }], { runtime: [], ...SANDBOX }), []);
  assert.deepEqual(checkFileClaims('Removed `src/app.js`.', [{ changes: [{ path: './src/app.js', status: 'M' }] }], { runtime: [], ...SANDBOX }), []);
});
