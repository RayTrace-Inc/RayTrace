import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openEvidenceStore } from './evidence-store.mjs';
import { captureHealth } from './capture-health.mjs';

test('multi-agent compound sandbox sessions remain distinct in agent_sessions while joining sandbox markers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-f2-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  const sandbox = 'rtp-' + 'a'.repeat(32);
  const otherSandbox = 'rtp-' + 'b'.repeat(32);
  const sessA = `${sandbox}:11111111-1111-4111-8111-111111111111`;
  const sessB = `${sandbox}:22222222-2222-4222-8222-222222222222`;
  const sessOther = `${otherSandbox}:33333333-3333-4333-8333-333333333333`;
  const t0 = Date.now() - 5000;
  try {
    for (const [sid, spanId, callId] of [[sessA, 'sp-a', 'toolu_a'], [sessB, 'sp-b', 'toolu_b'], [sessOther, 'sp-c', 'toolu_c']]) {
      store.recordExchange({
        event_type: 'model.exchange',
        session_id: sid,
        session_started_at: new Date(t0).toISOString(),
        trace_id: `tr-${spanId}`,
        span_id: spanId,
        timestamp: new Date(t0).toISOString(),
        completed_at: new Date(t0 + 200).toISOString(),
        provider: 'claude-code',
        route: '/claude-code/v1/messages',
        method: 'POST',
        request: { payload: { model: 'claude-sonnet', input: [] } },
        response: { status: 200, payload: { status: 'completed', output: [{ type: 'function_call', call_id: callId, name: 'Bash', arguments: JSON.stringify({ command: 'echo hi' }) }] } },
      });
    }
    const candidates = store.markerCandidates({ sessionId: sandbox, includeRoots: true });
    assert.deepEqual(candidates.map((c) => c.external_call_id).sort(), ['toolu_a', 'toolu_b']);
    const windowed = store.candidatesInWindow(t0 - 1000, t0 + 1000, { sessionId: sandbox });
    assert.deepEqual(windowed.map((c) => c.external_call_id).sort(), ['toolu_a', 'toolu_b']);
    assert.equal(captureHealth({ sessionId: sessA }).live, 'unknown');
    assert.notEqual(captureHealth({ sessionId: sessA }).live, 'not_applicable');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
