import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEvidenceStore } from './evidence-store.mjs';
import { readTraces } from './trace-view.mjs';
import { normalizeOpenCodeExchange } from './opencode-adapter.mjs';
import { segment } from './step-attribution.mjs';

test('Anthropic messages preserve text and tool ordering through the local trace', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-oc-order-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const row = { span_id: 'ex1', trace_id: 'trace', session_id: 'session', provider: 'anthropic', route: '/v1/messages', method: 'POST', timestamp: '2026-12-01T00:00:00Z', completed_at: '2026-12-01T00:00:01Z', request: { payload: { messages: [{ role: 'user', content: 'Run commands' }] } }, response: { status: 200, payload: { type: 'message', content: [{ type: 'text', text: 'Before.' }, { type: 'tool_use', id: 'a', name: 'bash', input: { command: 'ls' } }, { type: 'text', text: 'After.' }, { type: 'tool_use', id: 'b', name: 'bash', input: { command: 'pwd' } }] } } };
  const normalized = normalizeOpenCodeExchange(row), output = normalized.response.payload.output;
  assert.deepEqual(output.map(x => x.type), ['message', 'function_call', 'message', 'function_call']);
  assert.equal(segment({ payload: normalized.request.payload, response: { output } }, 1).ownNote, 'Before.');
  store.recordExchange(row);
  const [trace] = await readTraces(store, { includeHistory: true });
  assert.deepEqual(trace.events.filter(e => e.title === 'Model answer' || e.title.startsWith('Tool call:')).map(e => e.title), ['Model answer', 'Tool call: bash', 'Model answer', 'Tool call: bash']);
});

test('streamed message text stays on the correct side of a tool call', () => {
  const events = [{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'before' } }, { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'a', name: 'bash', input: {} } }, { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"command":"ls"}' } }, { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'after' } }];
  const output = normalizeOpenCodeExchange({ provider: 'anthropic', response: { payload: { events } } }).response.payload.output;
  assert.deepEqual(output.map(x => x.type), ['message', 'function_call', 'message']);
  assert.equal(output[1].arguments, '{"command":"ls"}');
});

test('legacy completion chunks join into one assistant message', () => {
  const events = [{ completion: 'Hel' }, { completion: 'lo' }];
  const output = normalizeOpenCodeExchange({ provider: 'anthropic', response: { payload: { events } } }).response.payload.output;
  assert.deepEqual(output, [{ type: 'message', role: 'assistant', content: 'Hello' }]);
});

test('text_delta without a preceding content_block_start is preserved', () => {
  const indexed = [
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } },
  ];
  assert.deepEqual(
    normalizeOpenCodeExchange({ provider: 'anthropic', response: { payload: { events: indexed } } }).response.payload.output,
    [{ type: 'message', role: 'assistant', content: 'Hello' }],
  );
  const unindexed = [
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } },
  ];
  assert.deepEqual(
    normalizeOpenCodeExchange({ provider: 'anthropic', response: { payload: { events: unindexed } } }).response.payload.output,
    [{ type: 'message', role: 'assistant', content: 'Hello' }],
  );
});
