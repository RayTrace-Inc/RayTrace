// A connection the sandbox firewall refused (`egress_refused`) must raise the
// dataset's `risk_level` to 'high' and appear in the PR report. Built through
// the real `readTraces` (`proxy/trace-view.mjs`) path so the call shape matches
// production (`network` is destination strings, `egress_refused` is refused
// destinations, `egress_violations` are non-enforced policy matches).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { readTraces } from '../proxy/trace-view.mjs';
import { sandboxFactPage } from '../proxy/gvisor-forwarder.mjs';
import { buildDatasetRecords } from './dataset-export.mjs';
import { formatReport } from './report.mjs';

const SANDBOX_ID = 'rtp-11111111111111111111111111111111';

async function traceFromStore(t, facts, egressPolicy = null) {
  const dir = mkdtempSync(join(tmpdir(), 'raytace-egress-risk-'));
  const file = join(dir, 'evidence.db');
  const store = openEvidenceStore(file);
  t.after(() => { try { store.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });

  const ts = Date.now();
  store.recordExchange({
    event_type: 'model.exchange',
    span_id: 'ex-1',
    trace_id: 'turn-1',
    session_id: SANDBOX_ID,
    session_started_at: new Date(ts - 1000).toISOString(),
    provider: 'anthropic',
    route: '/v1/messages',
    method: 'POST',
    timestamp: new Date(ts).toISOString(),
    completed_at: new Date(ts + 500).toISOString(),
    metrics: { cost: null, input_tokens: 10, output_tokens: 20 },
    request: { headers: {}, bytes: 50, sha256: 'r1', payload: { model: 'claude-sonnet-4-6', input: [{ role: 'user', type: 'message', content: 'fetch' }] } },
    response: { status: 200, headers: {}, bytes: 100, sha256: 's1', payload: { output: [{ type: 'function_call', call_id: 'call_1', name: 'Bash', arguments: '{"command":"curl https://evil.test"}' }] } },
  });

  if (facts.length) {
    const page = sandboxFactPage({
      facts: facts.map((f, idx) => ({ id: idx + 1, call_id: 'call_1', last_ns: String(ts * 1e6), ...f })),
    });
    store.recordActivityFacts({ containerId: 'c'.repeat(64), projectId: SANDBOX_ID, facts: page.facts });
  }

  const traces = await readTraces(store, {
    includeHistory: true,
    includeActivity: true,
    egressForSandbox: egressPolicy ? () => egressPolicy : undefined,
  });
  return traces[0];
}

test('a firewall-refused connection raises dataset risk_level to high and appears in the report', async (t) => {
  const trace = await traceFromStore(t, [
    { fact_id: 'f1', kind: 'network', name: 'evil.test', port: 443, outcomes: { refused_by_policy: 1 } },
  ]);
  const records = buildDatasetRecords(trace);
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].observed.network, ['evil.test:443']);
  assert.equal(records[0].labels.risk_level, 'high');

  const md = formatReport(trace);
  assert.match(md, /Egress policy:.*1 refused connection/);
  assert.match(md, /evil\.test:443/);
});

test('non-enforced egress_violations do not say blocked in the report and do not become high risk', async (t) => {
  const egressPolicy = { mode: 'audit', default: 'deny', rules: [] };
  const trace = await traceFromStore(t, [
    { fact_id: 'f1', kind: 'network', name: 'example.com', port: 443 },
  ], egressPolicy);
  assert.equal(trace.callVerifications[0].egress_violations.length > 0, true);
  assert.equal(trace.callVerifications[0].egress_refused, undefined);

  const records = buildDatasetRecords(trace);
  assert.equal(records[0].labels.risk_level, 'low');

  const md = formatReport(trace);
  assert.doesNotMatch(md, /Egress policy/);
  assert.doesNotMatch(md, /blocked/i);
});

test('an allowed connection or no network facts stays risk_level none with no egress section', async (t) => {
  for (const facts of [
    [{ fact_id: 'f1', kind: 'network', name: 'api.github.com', port: 443 }],
    [],
  ]) {
    const trace = await traceFromStore(t, facts);
    const records = buildDatasetRecords(trace);
    assert.equal(records[0].labels.risk_level, 'none');
    assert.doesNotMatch(formatReport(trace), /Egress policy/);
  }
});
