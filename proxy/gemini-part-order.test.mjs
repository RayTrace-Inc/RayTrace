import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openEvidenceStore } from './evidence-store.mjs';
import { readTraces } from './trace-view.mjs';
import { normalizeGeminiExchange } from './gemini-adapter.mjs';
import { segment } from './step-attribution.mjs';

test('Gemini text and calls retain their order through storage and trace export', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-gem-order-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const parts = [{ text: 'Before. ' }, { functionCall: { id: 'call1', name: 'shell', args: { command: 'ls' } } }, { text: 'After first. ' }, { functionCall: { id: 'call2', name: 'shell', args: { command: 'pwd' } } }, { text: 'After second.' }];
  const row = { span_id: 'ex1', trace_id: 'trace', session_id: 'session', provider: 'gemini', route: '/v1/models/gemini:generateContent', method: 'POST', timestamp: '2026-12-01T00:00:00Z', completed_at: '2026-12-01T00:00:01Z', request: { payload: { contents: [{ role: 'user', parts: [{ text: 'Run commands' }] }] } }, response: { status: 200, payload: { candidates: [{ content: { parts } }] } } };
  const normalized = normalizeGeminiExchange(row);
  const output = normalized.response.payload.output;
  assert.deepEqual(output.map((x) => x.type), ['message', 'function_call', 'message', 'function_call', 'message']);
  assert.equal(segment({ payload: normalized.request.payload, response: { output } }, 1).ownNote, 'Before. ');
  assert.equal(segment({ payload: normalized.request.payload, response: { output } }, 3).ownNote, 'Before. \nAfter first. ');
  store.recordExchange(row);
  const [trace] = await readTraces(store, { includeHistory: true });
  const steps = trace.events.filter((e) => e.title === 'Model answer' || e.title.startsWith('Tool call:'));
  assert.deepEqual(steps.map((e) => e.title), ['Model answer', 'Tool call: Bash', 'Model answer', 'Tool call: Bash', 'Model answer']);
});

test('streamed text chunks stay around the calls that separate them', () => {
  const events = [
    { candidates: [{ content: { parts: [{ text: 'Before ' }] } }] },
    { candidates: [{ content: { parts: [{ text: 'call.' }, { thought: true, text: 'private' }, { functionCall: { id: 'x', name: 'shell', args: {} } }] } }] },
    { candidates: [{ content: { parts: [{ text: 'After.' }] } }] },
  ];
  const output = normalizeGeminiExchange({ provider: 'gemini', response: { payload: { events } } }).response.payload.output;
  assert.deepEqual(output.map((item) => item.type), ['message', 'function_call', 'message']);
  assert.deepEqual(output.filter((item) => item.type === 'message').map((item) => item.content), ['Before call.', 'After.']);
});
