import test from 'node:test';
import assert from 'node:assert/strict';
import { reportedSuccess, toolResultFacts, toolResultStatus } from './tool-metadata.mjs';
import { openEvidenceStore } from './evidence-store.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('incomplete tool results are not marked successful from text or stale metadata', () => {
  for (const [status, expected] of [['in_progress', 'Still running'], ['cancelled', 'Cancelled'], ['omitted', 'Output omitted']]) {
    const item = { type: 'function_call_output', status, output: 'Script completed\npartial' };
    assert.equal(toolResultStatus(item), expected);
    assert.equal(reportedSuccess(item), null);
    assert.equal(toolResultFacts(item).impliedSuccess, undefined);
  }
  assert.equal(reportedSuccess({ status: 'in_progress', is_error: true, output: 'failed' }), false);
  assert.equal(reportedSuccess({ output: 'file updated' }), true);
  assert.equal(reportedSuccess({ output: 'Wall time: 0.1 seconds\nProcess exited with code 0\nOutput:\nok' }), true);
});

test('CLI JSON export keeps an in-progress file write outcome unknown', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-pending-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const s = openEvidenceStore(join(home, 'evidence.db'));
  const p = { role: 'user', type: 'message', content: 'Edit file' };
  const c = { type: 'function_call', call_id: 'c1', name: 'Write', arguments: '{"path":"a.txt"}' };
  for (const [i, input, output] of [[1, [p], [c]], [2, [p, c, { type: 'function_call_output', call_id: 'c1', status: 'in_progress', output: 'working' }], [{ type: 'message', content: 'Waiting.' }]]]) {
    s.recordExchange({ event_type: 'model.exchange', span_id: `ex${i}`, trace_id: 'demo', session_id: 'demo', provider: 'openai', route: '/v1/responses', method: 'POST', timestamp: '2026-12-01T00:00:00Z', completed_at: '2026-12-01T00:00:01Z', request: { headers: {}, payload: { model: 'test', input } }, response: { status: 200, headers: {}, payload: { output } } });
  }
  const id = s.db.prepare('select id from agent_turns limit 1').get().id;
  s.close();
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url)), 'export', id, '--format', 'json'], { encoding: 'utf8', env: { ...process.env, RAYTRACE_HOME: home } });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).trace.call_verifications[0].succeeded, null);
});
