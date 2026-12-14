import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { exportDatasetCommand } from '../src/dataset-export.mjs';

test('dataset call intent does not include model text written after that call', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-dataset-order-')), dbPath = join(dir, 'evidence.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openEvidenceStore(dbPath);
  store.recordExchange({ event_type: 'model.exchange', span_id: 'ex1', trace_id: 'turn', session_id: 'session', provider: 'openai', route: '/v1/responses', method: 'POST', timestamp: '2026-12-01T00:00:00Z', completed_at: '2026-12-01T00:00:01Z', request: { payload: { input: [{ role: 'user', type: 'message', content: 'run' }] } }, response: { status: 200, payload: { output: [
    { type: 'message', role: 'assistant', content: 'First intention.' },
    { type: 'function_call', call_id: 'a', name: 'Bash', arguments: '{"command":"ls"}' },
    { type: 'message', role: 'assistant', content: 'Second intention.' },
    { type: 'function_call', call_id: 'b', name: 'Bash', arguments: '{"command":"pwd"}' },
    { type: 'message', role: 'assistant', content: 'Retrospective.' },
  ] } } });
  store.close();
  const content = await exportDatasetCommand({}, { dbPath, env: {}, stdout: { write() {} } });
  const records = content.trim().split('\n').map(JSON.parse);
  assert.deepEqual(records.map(r => [r.call_id, r.call.model_intent]), [['a', 'First intention.'], ['b', 'First intention.\nSecond intention.']]);
});
