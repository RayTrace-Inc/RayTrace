import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openEvidenceStore } from './evidence-store.mjs';
import { readTraces } from './trace-view.mjs';
import { checkFileClaims } from './file-claims.mjs';

test('relative paths never corroborate a different path merely sharing a suffix', () => {
  const claim = 'Updated `src/app.js`.';
  for (const path of ['app.js', 'other/src/app.js']) assert.deepEqual(checkFileClaims(claim, [{ changes: [{ path }] }]), [{ path: 'src/app.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims(claim, [{ changes: [{ path: 'src/app.js' }] }]), []);
  assert.deepEqual(checkFileClaims(claim, [{ changes: [{ path: 'other.js' }] }, { observed_path: '/workspace/src/app.js', target_role: 'write', outcome: 'succeeded' }]), []);
});

test('recorded snapshot of a different file cannot hide a claim warning in CLI export', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-claim-scope-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  const session = 'rtp-' + 'b'.repeat(32), at = '2026-01-01T00:00:00.000Z';
  const base = { session_id: session, trace_id: 'turn', provider: 'openai', route: '/v1/responses', method: 'POST', session_started_at: at };
  store.recordExchange({ ...base, span_id: 'ex1', timestamp: at, completed_at: '2026-01-01T00:00:01.000Z', request: { payload: { input: [{ type: 'message', role: 'user', content: 'Edit file' }] } }, response: { status: 200, payload: { output: [{ type: 'function_call', call_id: 'c1', name: 'Bash', arguments: '{"command":"touch other/src/app.js"}' }] } } });
  const sess = store.db.prepare('SELECT id FROM agent_sessions WHERE external_session_id = ?').get(session);
  store.recordSnapshot({ sessionId: sess.id, agentSessionId: session, snapshot: { taken_on: 'tool', call_id: 'c1', changed: true, taken_at: '2026-01-01T00:00:01.000Z', commit: 'one', parent: 'zero', changes: [{ path: 'other/src/app.js', status: 'M' }] } });
  store.recordExchange({ ...base, span_id: 'ex2', timestamp: '2026-01-01T00:00:02.000Z', completed_at: '2026-01-01T00:00:03.000Z', request: { payload: { input: [{ type: 'message', role: 'user', content: 'Edit file' }, { type: 'function_call_output', call_id: 'c1', output: 'ok' }] } }, response: { status: 200, payload: { output: [{ type: 'message', role: 'assistant', content: 'Updated `src/app.js`.' }] } } });
  const [trace] = await readTraces(store, { includeHistory: true }); const turnId = trace.id; store.close();
  const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [cli, 'export', turnId, '--format', 'json'], { encoding: 'utf8', env: { ...process.env, RAYTRACE_HOME: dir, RAYTRACE_NO_UPDATE_CHECK: '1' } });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout).trace.file_claims.map(x => x.path), ['src/app.js']);
});
