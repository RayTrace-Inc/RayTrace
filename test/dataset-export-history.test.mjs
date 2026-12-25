import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { readTraces } from '../proxy/trace-view.mjs';

test('dataset CLI exports the entire history and a long turn beyond the dashboard limit', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-dataset-history-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dbPath = join(home, 'evidence.db');
  const store = openEvidenceStore(dbPath);
  const first = Date.UTC(2026, 11, 10);
  const longTurnSize = 2_001;

  function record(index, traceId) {
    const timestamp = new Date(first + index * 1_000).toISOString();
    const input = [{ role: 'user', type: 'message', content: traceId }];
    if (index > 1) input.push({ type: 'function_call_output', call_id: `call-${index - 1}`, output: 'ok' });
    store.recordExchange({
      event_type: 'model.exchange',
      span_id: `exchange-${index}`,
      trace_id: traceId,
      session_id: 'rtp-dataset-history-test',
      session_started_at: new Date(first).toISOString(),
      provider: 'anthropic',
      route: '/v1/messages',
      method: 'POST',
      timestamp,
      completed_at: timestamp,
      metrics: {},
      request: { headers: {}, payload: { input } },
      response: { status: 200, payload: { output: [{
        type: 'function_call',
        call_id: `call-${index}`,
        name: 'Bash',
        arguments: '{"command":"true"}',
      }] } },
    });
  }

  try {
    record(0, 'old-turn');
    for (let index = 1; index <= longTurnSize; index++) record(index, 'long-turn');

    const dashboard = await readTraces(store, { turnId: 'exchange-1', evidence: false });
    assert.equal(dashboard[0].requests.length, 2_000);
    assert.equal(dashboard[0].captureComplete, false);
  } finally {
    store.close();
  }

  function exportedCalls(...flags) {
    const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [cli, 'export', '--dataset', ...flags], {
      env: { ...process.env, RAYTRACE_HOME: home },
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split('\n').map(line => JSON.parse(line).call_id);
  }

  const historical = exportedCalls();
  const scoped = exportedCalls('exchange-1');
  console.log(`Historical export: ${historical.length} of ${longTurnSize + 1} calls; oldest present: ${historical.includes('call-0')}`);
  console.log(`Scoped export: ${scoped.length} of ${longTurnSize} calls; newest present: ${scoped.includes(`call-${longTurnSize}`)}`);
  assert.equal(historical.length, longTurnSize + 1);
  assert.equal(scoped.length, longTurnSize);
  assert.deepEqual(new Set(scoped), new Set(Array.from({ length: longTurnSize }, (_, i) => `call-${i + 1}`)));
  assert.deepEqual(new Set(historical), new Set([...scoped, 'call-0']));
});
