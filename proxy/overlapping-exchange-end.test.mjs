import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { openEvidenceStore } from './evidence-store.mjs';
import { readTraces } from './trace-view.mjs';

test('overlapping requests retain the latest completion in the trace and local export', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'overlap-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const s = openEvidenceStore(join(home, 'evidence.db'));
  const p = { role: 'user', type: 'message', content: 'Do work' };
  const call = { type: 'function_call', call_id: 'c1', name: 'Bash', arguments: '{"command":"echo hi"}' };
  for (const [id, start, end, input, output] of [
    ['first', '00', '10', [p], [call]],
    ['second', '01', '02', [p, call, { type: 'function_call_output', call_id: 'c1', output: 'hi' }], [{ type: 'message', content: 'Done' }]],
  ]) s.recordExchange({ event_type: 'model.exchange', span_id: id, session_id: 'session', trace_id: 'demo', provider: 'openai', route: '/v1/responses', method: 'POST', timestamp: `2026-12-01T00:00:${start}Z`, completed_at: `2026-12-01T00:00:${end}Z`, request: { headers: {}, payload: { model: 'test', input } }, response: { status: 200, headers: {}, payload: { output } } });
  const id = s.db.prepare('select id from agent_turns limit 1').get().id;
  const trace = (await readTraces(s, { turnId: id }))[0];
  assert.equal(trace.endedAt, '2026-12-01T00:00:10.000Z');
  s.close();
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'bin/raytrace.mjs', 'export', id, '--format', 'json'], { cwd: new URL('..', import.meta.url), env: { ...process.env, RAYTRACE_HOME: home }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).trace.ended_at, '2026-12-01T00:00:10.000Z');
});
