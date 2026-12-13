import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatReport, summarize } from '../src/report.mjs';

// Each snapshot's changes are relative to the previous snapshot
// (worker/sandbox/claude-hook.mjs). The comment reports what the run changed
// from its start: statuses as the dashboard works them out (#85, #104), and
// line counts only where they are the net diff (git diff start..end).
const change = (path, status, added = 1, removed = 0) => ({ path, status, added, removed });
const trace = (...steps) => ({
  status: 'complete', model: 'm', requests: [],
  callVerifications: steps.map((changes, i) => ({ kind: 'command', name: 'Bash', proposed: `step ${i}`, verified: true,
    snapshot: { changed: changes.length > 0, parent: `c${i}`, commit: `c${i + 1}`, changes } })),
});
const files = (...steps) => summarize(trace(...steps)).files;
const fileLines = (body) => body.split('\n').filter((line) => line.startsWith('- <code>'));

test('a single edit keeps its status and exact line counts', () => {
  assert.deepEqual(files([change('a.js', 'M', 2, 4)]), [{ path: 'a.js', status: 'M', added: 2, removed: 4, steps: 1 }]);
  assert.deepEqual(fileLines(formatReport(trace([change('a.js', 'M', 2, 4)]))), ['- <code>a.js</code> M +2 −4']);
});

test('a file created then edited is added with its final line count', () => {
  // git diff from the start: +5 for the new file, then one line replaced and one appended -> +6 -0.
  const steps = [[change('new.js', 'A', 5)], [change('new.js', 'M', 1, 1)], [change('new.js', 'M', 1, 0)]];
  assert.deepEqual(files(...steps), [{ path: 'new.js', status: 'A', added: 6, removed: 0, steps: 3 }]);
  assert.deepEqual(fileLines(formatReport(trace(...steps))), ['- <code>new.js</code> A +6 −0']);
});

test('an existing file edited in several steps says so instead of summing counts', () => {
  const steps = [[change('a.js', 'M', 2, 1)], [change('a.js', 'M', 1, 2)]];
  assert.deepEqual(files(...steps), [{ path: 'a.js', status: 'M', added: null, removed: null, steps: 2 }]);
  assert.deepEqual(fileLines(formatReport(trace(...steps))), ['- <code>a.js</code> M (changed in 2 steps; net lines not known)']);
});

test('an existing file edited then deleted removes its original lines', () => {
  // 10 lines at the start; +2 -1 leaves 11; deleting removes 11 -> net -10.
  assert.deepEqual(files([change('old.js', 'M', 2, 1)], [change('old.js', 'D', 0, 11)]),
    [{ path: 'old.js', status: 'D', added: 0, removed: 10, steps: 2 }]);
});

test('a temporary file created then deleted is not reported as changed', () => {
  const t = trace([change('tmp.txt', 'A', 3)], [change('tmp.txt', 'D', 0, 3)]);
  assert.deepEqual(summarize(t).files, []);
  assert.match(formatReport(t), /\*\*Files changed:\*\* 0/);
});

test('deleting and recreating an existing file is an edit', () => {
  assert.deepEqual(files([change('old.js', 'D', 0, 3)], [change('old.js', 'A', 5)]),
    [{ path: 'old.js', status: 'M', added: null, removed: null, steps: 2 }]);
});

test('repeated delete and recreate of an existing file ends in its last state', () => {
  const steps = [[change('o', 'D')], [change('o', 'A')], [change('o', 'D')], [change('o', 'A')]];
  assert.equal(files(...steps)[0].status, 'M');
  assert.equal(files(...steps.slice(0, 3))[0].status, 'D');
});

test('a file created, deleted and created again is added; deleted again it is gone', () => {
  assert.equal(files([change('t', 'A')], [change('t', 'D')], [change('t', 'A')])[0].status, 'A');
  assert.deepEqual(files([change('t', 'A')], [change('t', 'D')], [change('t', 'A')], [change('t', 'D')]), []);
});

test('a rename recorded as delete plus add lists both paths', () => {
  assert.deepEqual(files([change('old.txt', 'D', 0, 2), change('new.txt', 'A', 2)]).map((f) => `${f.status} ${f.path}`),
    ['D old.txt', 'A new.txt']);
});

test('a file recreated after being created and deleted counts only its final content', () => {
  assert.deepEqual(files([change('t', 'A', 3)], [change('t', 'D', 0, 3)], [change('t', 'A', 2)]),
    [{ path: 't', status: 'A', added: 2, removed: 0, steps: 3 }]);
});

test('a binary file keeps unknown counts', () => {
  assert.deepEqual(files([change('img.png', 'M', null, null)]), [{ path: 'img.png', status: 'M', added: null, removed: null, steps: 1 }]);
  assert.deepEqual(fileLines(formatReport(trace([change('img.png', 'A', null, null)]))), ['- <code>img.png</code> A']);
  assert.deepEqual(files([change('img.png', 'A', null, null)], [change('img.png', 'M', null, null)]),
    [{ path: 'img.png', status: 'A', added: null, removed: null, steps: 2 }]);
});

test('an edit and its undo are not reported as net line changes', () => {
  const [file] = files([change('a.js', 'M', 1, 1)], [change('a.js', 'M', 1, 1)]);
  assert.equal(file.added, null);
  assert.equal(file.removed, null);
});

test('steps without snapshots or without changes do not disturb the result', () => {
  const t = trace([change('a.js', 'A', 4)], [], [change('a.js', 'M', 1, 0)]);
  t.callVerifications.splice(1, 0, { kind: 'command', name: 'Bash', proposed: 'ls', verified: true });
  assert.deepEqual(summarize(t).files.map((f) => `${f.status} ${f.path} +${f.added} ${f.steps}`), ['A a.js +5 2']);
});

test('a write the snapshots never saw is still listed, and a later snapshot takes over', () => {
  const write = { kind: 'file', name: 'Write', proposed: 'w.txt', verified: true };
  assert.deepEqual(summarize({ callVerifications: [write] }).files, [{ path: 'w.txt', status: null }]);
  const t = trace([], [change('w.txt', 'A', 2)]);
  t.callVerifications[0] = { ...write, snapshot: t.callVerifications[0].snapshot };
  assert.deepEqual(summarize(t).files.map((f) => `${f.status} ${f.path} +${f.added}`), ['A w.txt +2']);
});

// The same per-step diffs the sandbox hook records, from a real repository:
// whatever the report states must agree with `git diff` from the first
// snapshot's parent to the last snapshot.
test('reported statuses and counts agree with git diff over the whole run', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync, appendFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'rt-report-net-'));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' });
  const at = (name) => join(dir, name);
  try {
    git('init', '-q');
    writeFileSync(at('keep.txt'), 'a\nb\nc\n');
    writeFileSync(at('gone.txt'), '1\n2\n3\n4\n');
    writeFileSync(at('back.txt'), 'x\ny\n');
    writeFileSync(at('undo.txt'), 'p\nq\n');
    git('add', '-A'); git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD').trim();
    const steps = [
      () => writeFileSync(at('new.txt'), 'one\ntwo\nthree\n'),
      () => { appendFileSync(at('new.txt'), 'four\n'); writeFileSync(at('keep.txt'), 'a\nB\nc\n'); },
      () => writeFileSync(at('tmp.txt'), 'scratch\n'),
      () => { rmSync(at('tmp.txt')); writeFileSync(at('gone.txt'), '1\n2\n3\n4\n5\n'); },
      () => { rmSync(at('gone.txt')); rmSync(at('back.txt')); },
      () => { writeFileSync(at('back.txt'), 'x\ny\nz\n'); writeFileSync(at('undo.txt'), 'p\nQ\n'); },
      () => { writeFileSync(at('undo.txt'), 'p\nq\n'); writeFileSync(at('img.bin'), Buffer.from([0, 1, 2, 0])); },
      () => writeFileSync(at('img.bin'), Buffer.from([0, 3, 0])),
    ];
    const calls = [];
    for (const step of steps) {
      step();
      git('add', '-A');
      const parent = git('rev-parse', 'HEAD').trim();
      git('commit', '-qm', 'step');
      const commit = git('rev-parse', 'HEAD').trim();
      const counts = new Map(git('diff-tree', '-r', '--numstat', '-z', '--no-commit-id', parent, commit).split('\0').filter(Boolean)
        .map((entry) => { const [a, r, ...p] = entry.split('\t'); return [p.join('\t'), [a, r]]; }));
      const statuses = git('diff-tree', '-r', '--name-status', '-z', '--no-commit-id', parent, commit).split('\0').filter(Boolean);
      const changes = [];
      for (let i = 0; i + 1 < statuses.length; i += 2) {
        const [a, r] = counts.get(statuses[i + 1]);
        changes.push({ path: statuses[i + 1], status: statuses[i][0], added: a === '-' ? null : Number(a), removed: r === '-' ? null : Number(r) });
      }
      calls.push({ kind: 'command', name: 'Bash', proposed: 'step', verified: true, snapshot: { changed: true, parent, commit, changes } });
    }
    const final = git('rev-parse', 'HEAD').trim();
    const truth = new Map();
    const names = git('diff', '--no-renames', '--name-status', '-z', base, final).split('\0').filter(Boolean);
    for (let i = 0; i + 1 < names.length; i += 2) truth.set(names[i + 1], { status: names[i][0] });
    for (const entry of git('diff', '--no-renames', '--numstat', '-z', base, final).split('\0').filter(Boolean)) {
      const [a, r, ...p] = entry.split('\t');
      Object.assign(truth.get(p.join('\t')), { added: a === '-' ? null : Number(a), removed: r === '-' ? null : Number(r) });
    }
    const reported = summarize({ callVerifications: calls }).files;
    // undo.txt was edited and edited back: git sees no change, the steps cannot tell.
    assert.deepEqual(reported.map((f) => f.path).filter((p) => p !== 'undo.txt').sort(), [...truth.keys()].sort());
    for (const f of reported) {
      if (f.path === 'undo.txt') { assert.equal(f.added, null); continue; }
      assert.equal(f.status, truth.get(f.path).status, f.path);
      if (f.added != null || f.removed != null) assert.deepEqual([f.added, f.removed], [truth.get(f.path).added, truth.get(f.path).removed], f.path);
    }
    assert.deepEqual(reported.filter((f) => f.added != null).map((f) => f.path).sort(), ['gone.txt', 'keep.txt', 'new.txt']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a gap in the snapshot chain leaves combined counts unknown', () => {
  const t = trace([change('new.js', 'A', 5)], [change('new.js', 'M', 1, 0)]);
  t.callVerifications[1].snapshot.parent = 'elsewhere';   // a snapshot this run did not take came in between
  assert.deepEqual(summarize(t).files, [{ path: 'new.js', status: 'A', added: null, removed: null, steps: 2 }]);
});

test('snapshots out of order leave combined counts unknown', () => {
  const t = trace([change('new.js', 'A', 5)], [change('new.js', 'M', 1, 0)]);
  t.callVerifications.reverse();
  assert.equal(summarize(t).files[0].added, null);
});

test('the same snapshot listed for two calls is counted once', () => {
  const t = trace([change('new.js', 'A', 5)], [change('new.js', 'M', 1, 0)]);
  t.callVerifications.push({ ...t.callVerifications[1] });
  assert.deepEqual(summarize(t).files, [{ path: 'new.js', status: 'A', added: 6, removed: 0, steps: 2 }]);
});

test('counts that do not add up are not reported', () => {
  // A created file cannot lose more lines than it gained; such records are inconsistent.
  assert.deepEqual(files([change('n', 'A', 1)], [change('n', 'M', 0, 3)]), [{ path: 'n', status: 'A', added: null, removed: null, steps: 2 }]);
});

test('a type change and a switch to binary keep honest counts', () => {
  assert.deepEqual(files([change('link', 'T', 1, 4)]), [{ path: 'link', status: 'T', added: 1, removed: 4, steps: 1 }]);
  assert.deepEqual(files([change('f', 'A', 3)], [change('f', 'M', null, null)]), [{ path: 'f', status: 'A', added: null, removed: null, steps: 2 }]);
});

test('unchanged snapshots between steps do not break the chain', () => {
  const t = trace([change('new.js', 'A', 5)], [], [change('new.js', 'M', 1, 0)]);
  t.callVerifications[1].snapshot = { changed: false, parent: 'c2', commit: 'c2', changes: [] };
  t.callVerifications[2].snapshot.parent = 'c2';
  t.callVerifications[0].snapshot.commit = 'c2';
  assert.equal(summarize(t).files[0].added, 6);
});

test('unsnapshotted native file writers across OpenCode, Gemini, and Hermes are counted in files changed while reads are not', () => {
  const t = {
    status: 'completed',
    model: 'qwen3-audit',
    requests: [],
    callVerifications: [
      { kind: 'file', name: 'read', category: 'read', proposed: 'alpha.txt', verified: false },
      { kind: 'file', name: 'write', category: 'write', proposed: 'alpha.txt', succeeded: true, verified: false },
      { kind: 'file', name: 'edit', category: 'edit', proposed: 'beta.txt', succeeded: true, verified: false },
      { kind: 'file', name: 'write_file', category: 'write', proposed: 'gamma.txt', succeeded: true, verified: false },
      { kind: 'file', name: 'edit_file', category: 'edit', proposed: 'delta.txt', succeeded: true, verified: false },
      { kind: 'file', name: 'create_file', category: 'write', proposed: 'epsilon.txt', succeeded: true, verified: false },
      { kind: 'file', name: 'patch', category: 'edit', proposed: 'zeta.txt', succeeded: true, verified: false },
      { kind: 'file', name: 'str_replace_editor', category: 'read', proposed: 'ignored-view.txt', succeeded: true, verified: false },
      { kind: 'file', name: 'str_replace_editor', category: 'edit', proposed: 'eta.txt', succeeded: true, verified: false },
      { kind: 'file', name: 'write', category: 'write', proposed: 'failed.txt', succeeded: false, verified: false },
    ],
  };
  assert.deepEqual(
    summarize(t).files.map((f) => f.path),
    ['alpha.txt', 'beta.txt', 'gamma.txt', 'delta.txt', 'epsilon.txt', 'zeta.txt', 'eta.txt'],
  );
  assert.match(formatReport(t), /\*\*Files changed:\*\* 7/);
});
