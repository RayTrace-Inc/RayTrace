import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeAiderExchange } from './aider-adapter.mjs';
import { normalizeChatCompletion } from './chat-completions.mjs';
import { openEvidenceStore } from './evidence-store.mjs';
import { readTraces } from './trace-view.mjs';

const AIDER_TOOLS = [{ type: 'function', function: { name: 'replace_lines', parameters: { type: 'object' } } }];

test('Aider function-call edits map to Edit with file_path at read time without mutating stored responses', () => {
  const response = normalizeChatCompletion({
    id: 'chatcmpl-aider-sample',
    choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [
      { id: 'call-edit-1', type: 'function', function: { name: 'replace_lines', arguments: '{"explanation":"Update example","edits":[{"path":"src/example.mjs","original_lines":["old"],"updated_lines":["new"]}]}' } },
      { id: 'call-other-1', type: 'function', function: { name: 'other_tool', arguments: '{}' } },
    ] } }],
  });
  const row = {
    route: '/v1/chat/completions',
    request: { payload: { model: 'gpt-4o', tools: AIDER_TOOLS, messages: [{ role: 'user', content: 'Edit example' }] } },
    response: { payload: response },
  };
  const adapted = normalizeAiderExchange(row);
  assert.deepEqual(adapted.response.payload.output, [
    { type: 'function_call', call_id: 'call-edit-1', name: 'Edit', arguments: '{"explanation":"Update example","edits":[{"path":"src/example.mjs","original_lines":["old"],"updated_lines":["new"]}],"file_path":"src/example.mjs"}' },
    { type: 'function_call', call_id: 'call-other-1', name: 'other_tool', arguments: '{}' },
  ]);
  assert.equal(response.choices[0].message.tool_calls[0].function.name, 'replace_lines', 'stored provider response stays intact');
});

test('ordinary Chat Completions without Aider replace_lines tool definitions are unchanged', () => {
  const row = {
    route: '/v1/chat/completions',
    request: { payload: { model: 'gpt-4o', tools: [{ type: 'function', function: { name: 'replace_lines_other' } }], messages: [{ role: 'user', content: 'hi' }] } },
    response: { payload: normalizeChatCompletion({ choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'replace_lines', arguments: '{"path":"a.js"}' } }] } }] }) },
  };
  assert.equal(normalizeAiderExchange(row), row);
});

test('streamed Aider Chat Completions map replace_lines and top-level path -> file_path', () => {
  const response = normalizeChatCompletion({
    stream: true,
    events: [{ choices: [{ index: 0, delta: { tool_calls: [
      { index: 0, id: 'call-edit-stream', type: 'function', function: { name: 'replace_lines', arguments: '{"path":"src/app.mjs"}' } },
    ] } }] }],
  });
  const adapted = normalizeAiderExchange({
    route: '/v1/chat/completions?stream=true',
    request: { payload: { tools: AIDER_TOOLS, messages: [{ role: 'user', content: 'Edit app' }] } },
    response: { payload: response },
  });
  assert.equal(adapted.response.payload.output[0].name, 'Edit');
  assert.equal(adapted.response.payload.output[0].call_id, 'call-edit-stream');
  assert.deepEqual(JSON.parse(adapted.response.payload.output[0].arguments), { path: 'src/app.mjs', file_path: 'src/app.mjs' });
});

test('evidence store keeps raw replace_lines while readTraces surfaces Edit and file_path for the dashboard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-aider-store-'));
  const db = openEvidenceStore(join(dir, 'evidence.db'));
  try {
    const rawResponse = normalizeChatCompletion({
      id: 'chatcmpl-aider-db',
      choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [
        { id: 'call-db-1', type: 'function', function: { name: 'replace_lines', arguments: '{"edits":[{"path":"src/index.mjs","original_lines":["a"],"updated_lines":["b"]}]}' } },
      ] } }],
    });
    db.recordExchange({
      event_type: 'model.exchange',
      session_id: '11111111-1111-1111-1111-111111111111',
      session_started_at: '2026-12-09T00:00:00.000Z',
      span_id: 'span-aider-1',
      timestamp: '2026-12-09T00:00:01.000Z',
      completed_at: '2026-12-09T00:00:02.000Z',
      provider: 'openai',
      route: '/v1/chat/completions',
      method: 'POST',
      request: { payload: { model: 'gpt-4o', tools: AIDER_TOOLS, messages: [{ role: 'user', content: 'Update index' }] } },
      response: { status: 200, payload: rawResponse },
    });
    const stored = db.db.prepare('SELECT tool_name FROM agent_tool_calls WHERE external_call_id = ?').get('call-db-1');
    assert.equal(stored.tool_name, 'replace_lines', 'DB preserves the original model tool name');

    const traces = await readTraces(db, { includeHistory: true });
    assert.equal(traces.length, 1);
    const verification = traces[0].callVerifications.find((c) => c.call_id === 'call-db-1');
    assert.equal(verification?.name, 'Edit');
    assert.equal(verification?.kind, 'file');
    assert.equal(verification?.category, 'edit');
    assert.equal(traces[0].events.find((e) => e.title.startsWith('Tool call:'))?.title, 'Tool call: Edit');
    const stepRaw = JSON.parse(traces[0].events.find((e) => e.title === 'Tool call: Edit').raw);
    assert.equal(JSON.parse(stepRaw.arguments).file_path, 'src/index.mjs');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
