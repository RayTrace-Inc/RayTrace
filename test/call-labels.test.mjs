import test from 'node:test';
import assert from 'node:assert/strict';
import { callTargetPath, sandboxLabel } from '../dashboard/app/call-labels.ts';

const baseTrace = (sandboxId = undefined) => ({
  id: 'tr-1',
  provider: 'openai',
  model: 'qwen3-audit',
  title: 'Edit file',
  startedAt: '2026-12-13T17:20:43.447Z',
  ...(sandboxId ? { sandboxId } : {}),
  events: [],
  evidence: [],
  callVerifications: [],
});

test('sandboxLabel treats OpenCode, Gemini, and Hermes native file writers consistently with Claude Code Write/Edit', () => {
  const reportedOk = { state: 'ok', code: null, output: 'Wrote file successfully' };

  // Outside a sandbox: read stays in agent; file writers read as not covered.
  const localTrace = baseTrace();
  assert.equal(sandboxLabel(localTrace, { call_id: 'c0', exchange_id: 'e1', name: 'read', kind: 'file', category: 'read', verified: false, status: 'in_agent', error: null, match_score: null, match_basis: null }, reportedOk, '/tmp/alpha.txt').id, 'in_agent');
  for (const [name, category] of [
    ['Write', 'write'],
    ['write', 'write'],
    ['edit', 'edit'],
    ['patch', 'edit'],
    ['write_file', 'write'],
    ['edit_file', 'edit'],
    ['create_file', 'write'],
    ['replace', 'edit'],
    ['str_replace_editor', 'edit'],
  ]) {
    const label = sandboxLabel(localTrace, { call_id: `c-${name}`, exchange_id: 'e1', name, kind: 'file', category, verified: false, status: null, error: null, match_score: null, match_basis: null }, reportedOk, '/tmp/alpha.txt');
    assert.equal(label.id, 'not_covered', `${name} outside sandbox should be not_covered`);
  }

  // Editor read (`command: 'view'`, category: 'read') remains in_agent.
  assert.equal(
    sandboxLabel(localTrace, { call_id: 'c-view', exchange_id: 'e1', name: 'str_replace_editor', kind: 'file', category: 'read', verified: false, status: 'in_agent', error: null, match_score: null, match_basis: null }, reportedOk, '/tmp/alpha.txt').id,
    'in_agent',
  );

  // Inside a sandbox with snapshots: OpenCode `write`/`edit` and Gemini `write_file` verify against snapshots.
  const changedSnap = { changed: true, parent: 'p1', commit: 'c1', changes: [{ path: 'src/alpha.txt', status: 'M', added: 1, removed: 1 }], too_big: [] };
  const cleanSnap = { changed: false, parent: 'p1', commit: 'c1', changes: [], too_big: [] };
  const changedCall = (name, category) => ({
    call_id: `c-${name}`,
    exchange_id: 'e1',
    name,
    kind: 'file',
    category,
    verified: true,
    status: 'completed',
    error: null,
    match_score: 1,
    match_basis: 'snapshot',
    snapshot: changedSnap,
  });
  const sandboxTrace = baseTrace('rtp-' + '1'.repeat(32));
  for (const [name, category] of [['write', 'write'], ['edit', 'edit'], ['write_file', 'write'], ['edit_file', 'edit'], ['create_file', 'write']]) {
    const call = changedCall(name, category);
    sandboxTrace.callVerifications = [call];
    assert.equal(sandboxLabel(sandboxTrace, call, reportedOk, '/workspace/src/alpha.txt').id, 'file_changed', `${name} inside sandbox should check snapshot`);

    const unverifiedCall = { ...call, verified: false, status: null, snapshot: cleanSnap };
    sandboxTrace.callVerifications = [unverifiedCall];
    assert.equal(sandboxLabel(sandboxTrace, unverifiedCall, reportedOk, '/workspace/src/alpha.txt').id, 'no_change', `${name} with clean snapshot should flag no_change`);
  }

  assert.equal(callTargetPath({ file_path: '/workspace/a.ts' }), '/workspace/a.ts');
  assert.equal(callTargetPath({ filePath: '/workspace/b.ts' }), '/workspace/b.ts');
  assert.equal(callTargetPath({ path: '/workspace/c.ts' }), '/workspace/c.ts');
  assert.equal(callTargetPath({ absolute_path: '/workspace/d.ts' }), '/workspace/d.ts');
  assert.equal(callTargetPath({ notebook_path: '/workspace/e.ipynb' }), '/workspace/e.ipynb');
  assert.equal(callTargetPath({ command: 'ls' }), null);
});
