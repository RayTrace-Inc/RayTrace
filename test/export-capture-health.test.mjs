import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTraceJson } from '../src/export.mjs';

test('JSON export retains recording gaps and their interval context', () => {
  const health = { live: 'not_reporting', history: 'gaps_detected', issues: [{ reason: 'collection_gap', eventId: 'gap-1', at: 900, dropped: 4 }], checkedAt: 1000, scope: 'Selected recorded events; completeness is not certified' };
  const exported = JSON.parse(formatTraceJson({ id: 'turn', captureHealth: health }));
  assert.deepEqual(exported.trace.capture_health, health);
});

test('a recorded sandbox trace exports its SQLite capture health', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { openEvidenceStore } = await import('../proxy/evidence-store.mjs');
  const { readTraces } = await import('../proxy/trace-view.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'rt-export-health-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const session = 'rtp-' + 'a'.repeat(32), start = Date.parse('2026-01-01T00:00:00Z');
  store.recordExchange({ span_id: 'ex', trace_id: 'turn', session_id: session, provider: 'openai', route: '/v1/responses', method: 'POST', timestamp: new Date(start).toISOString(), completed_at: new Date(start + 1000).toISOString(), request: { payload: { input: [{ type: 'message', role: 'user', content: 'Hi' }] } }, response: { status: 200, payload: { output: [{ type: 'message', role: 'assistant', content: 'Hello' }] } } });
  store.saveCaptureProgress({ containerId: 'box', projectId: session, sourceId: 'boot', cursor: 1, coverage: { source_instance_id: 'boot', checked_at_ms: start + 1000, unavailable: true, streams: [{ id: 'conn', collector_id: 'boot', started_ms: start - 1, heartbeat_ms: start + 1000, clock_measured: true }] } });
  const [trace] = await readTraces(store, { includeHistory: true });
  assert.equal(trace.captureHealth.live, 'not_reporting');
  assert.deepEqual(JSON.parse(formatTraceJson(trace)).trace.capture_health, trace.captureHealth);
});

for (const compound of [false, true]) {
test(`export ends a watch at the next turn (compound session IDs: ${compound})`, async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { openEvidenceStore } = await import('../proxy/evidence-store.mjs');
  const { readTraces } = await import('../proxy/trace-view.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'rt-export-watch-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const session = 'rtp-' + 'b'.repeat(32), start = Date.parse('2026-01-01T00:00:00Z');
  const firstSession = compound ? session + ':11111111-1111-4111-8111-111111111111' : session;
  const secondSession = compound ? session + ':22222222-2222-4222-8222-222222222222' : session;
  store.recordExchange({ span_id: 'watch-ex', trace_id: 'watch-turn', session_id: firstSession,
    provider: 'openai', route: '/v1/responses', method: 'POST', timestamp: new Date(start).toISOString(),
    completed_at: new Date(start + 1000).toISOString(), request: { payload: { input: [{ type: 'message', role: 'user', content: 'Hi' }] } },
    response: { status: 200, payload: { output: [{ type: 'message', role: 'assistant', content: 'Done' }] } } });
  store.saveCaptureProgress({ containerId: 'box', projectId: session, sourceId: 'boot', cursor: 1,
    coverage: { source_instance_id: 'boot', checked_at_ms: start + 2000, forwarded_through_ms: start + 2000,
      streams: [{ id: 'conn', collector_id: 'boot', started_ms: start - 1,
        heartbeat_ms: start + 2000, ended_ms: start + 2000, clock_measured: true }] } });
  const [trace] = await readTraces(store, { includeHistory: true });
  const exported = JSON.parse(formatTraceJson(trace));
  assert.equal(exported.trace.capture_health.checkedInterval.until, start + 2000);
  assert.deepEqual(exported.trace.capture_health.watch, { endedAt: start + 2000, issues: [], history: 'no_known_gaps' });
  assert.deepEqual(exported.trace.capture_health.run, { history: 'no_known_gaps' });
  store.recordExchange({ span_id:'second-ex', trace_id:'second-turn', session_id:secondSession,
    provider:'openai', route:'/v1/responses', method:'POST', timestamp:new Date(start+1500).toISOString(),
    completed_at:new Date(start+1800).toISOString(),
    request:{payload:{input:[{type:'message',role:'user',content:'Second'}]}},
    response:{status:200,payload:{output:[]}} });
  const [first]=await readTraces(store,{turnId:trace.id});
  assert.equal(first.captureHealth.watch.endedAt,start+1500);
  assert.equal(first.captureHealth.checkedInterval.until,start+1499);
});
}
