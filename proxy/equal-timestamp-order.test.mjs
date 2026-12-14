import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openEvidenceStore } from './evidence-store.mjs';

const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
test('equal-time exchanges follow capture order in store readers and CLI export', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-exchange-order-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const s = openEvidenceStore(join(home, 'evidence.db'));
  const p = { role: 'user', type: 'message', content: 'Do work' };
  const c = { type: 'function_call', call_id: 'c1', name: 'Bash', arguments: '{"command":"echo hi"}' };
  for (const [id, input, output] of [
    ['z-first', [p], [{ type: 'message', role: 'assistant', content: 'Working' }, c]],
    ['a-last', [p, c, { type: 'function_call_output', call_id: 'c1', output: 'hi' }], [{ type: 'message', role: 'assistant', content: 'Final answer' }]],
  ]) s.recordExchange({ event_type: 'model.exchange', span_id: id, trace_id: 'demo', session_id: 'demo', provider: 'openai', route: '/v1/responses', method: 'POST', timestamp: '2026-12-01T00:00:00Z', completed_at: '2026-12-01T00:00:00Z', request: { headers: {}, payload: { model: 'test', input } }, response: { status: 200, headers: {}, payload: { status: 'completed', output } } });
  const id = s.db.prepare('select id from agent_turns limit 1').get().id;
  assert.deepEqual(s.turnExchanges(id).map((row) => row.span_id), ['z-first', 'a-last']);
  for (const options of [{ history: true }, {}, { history: true, externalSession: 'demo' }]) {
    assert.deepEqual(s.exchangeRows(options).map((row) => row.span_id), ['z-first', 'a-last']);
    assert.deepEqual(s.exchangeRows({ ...options, limit: 1 }).map((row) => row.span_id), ['a-last']);
  }
  s.close();
  const run = spawnSync(process.execPath, [cli, 'export', id, '--format', 'json'], { encoding: 'utf8', env: { ...process.env, RAYTRACE_HOME: home } });
  assert.equal(run.status, 0, run.stderr);
  const trace = JSON.parse(run.stdout).trace;
  assert.deepEqual(trace.requests.map((r) => r.id), ['z-first', 'a-last']);
  assert.equal(trace.answer, 'Final answer');
});

test('different timestamps still sort by recorded time, not insertion order', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-time-order-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const s = openEvidenceStore(join(home, 'evidence.db'));
  for (const [id, time] of [['inserted-first', '2026-12-01T00:00:01Z'], ['inserted-last', '2026-12-01T00:00:00Z']]) {
    s.recordExchange({ event_type: 'model.exchange', span_id: id, trace_id: id, session_id: 'demo', provider: 'openai', route: '/v1/responses', method: 'POST', timestamp: time, completed_at: time, request: { headers: {}, payload: { model: 'test', input: [{ role: 'user', content: id }] } }, response: { status: 200, headers: {}, payload: { status: 'completed', output: [] } } });
  }
  assert.deepEqual(s.exchangeRows({ history: true }).map((row) => row.span_id), ['inserted-last', 'inserted-first']);
  s.close();
});
