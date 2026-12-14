import test from 'node:test';
import assert from 'node:assert/strict';
import { formatReport } from '../src/report.mjs';

test('report distinguishes complete, partial, absent, and zero costs', () => {
  const report = (requests) => formatReport({ id: 'demo', requests, callVerifications: [] });
  assert.match(report([{ cost: 0.1 }, { cost: null }]), /\*\*Cost:\*\* \$0\.1000 \(partial: 1\/2 requests\)/);
  assert.match(report([{ cost: 0 }, { cost: null }]), /\*\*Cost:\*\* \$0\.0000 \(partial: 1\/2 requests\)/);
  assert.match(report([{ cost: 0.1 }, { cost: 0 }]), /\*\*Cost:\*\* \$0\.1000\n/);
  assert.match(report([{ cost: null }]), /\*\*Cost:\*\* unknown/);
  assert.match(report([]), /\*\*Cost:\*\* unknown/);
});

test('local CLI report labels an incompletely priced recorded trace', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const { openEvidenceStore } = await import('../proxy/evidence-store.mjs');
  const home = mkdtempSync(join(tmpdir(), 'raytrace-partial-cost-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const s = openEvidenceStore(join(home, 'evidence.db'));
  const p = { role: 'user', type: 'message', content: 'Show usage' };
  const c = { type: 'function_call', call_id: 'c1', name: 'Bash', arguments: '{"command":"echo hi"}' };
  for (const [i, input, output, cost] of [[1, [p], [c], 0.1], [2, [p, c, { type: 'function_call_output', call_id: 'c1', output: 'hi' }], [{ type: 'message', content: 'Done.' }], null]]) {
    s.recordExchange({ event_type: 'model.exchange', span_id: `ex${i}`, trace_id: 'demo', session_id: 'demo', provider: 'openai', route: '/v1/responses', method: 'POST', timestamp: '2026-12-01T00:00:00Z', completed_at: '2026-12-01T00:00:01Z', metrics: { cost }, request: { headers: {}, payload: { model: 'test', input } }, response: { status: 200, headers: {}, payload: { output } } });
  }
  const id = s.db.prepare('select id from agent_turns limit 1').get().id;
  s.close();
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url)), 'report', id], { encoding: 'utf8', env: { ...process.env, RAYTRACE_HOME: home } });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /\*\*Cost:\*\* \$0\.1000 \(partial: 1\/2 requests\)/);
});
