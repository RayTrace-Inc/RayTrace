import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeGeminiExchange } from './gemini-adapter.mjs';
import { evidenceFor } from './experiment-engine.mjs';

test('normalizeGeminiExchange aligns call_ids across omitted vs {} vs reordered args and includes history functionCall in input', () => {
  const turn1 = normalizeGeminiExchange({
    provider: 'gemini',
    session_id: 'sess-gem-1',
    route: '/v1beta/models/gemini-2.5-flash:generateContent',
    request: { payload: { contents: [{ role: 'user', parts: [{ text: 'status' }] }] } },
    response: { payload: { candidates: [{ content: { parts: [{ functionCall: { name: 'git_status' } }] } }] } },
  });

  const turn2 = normalizeGeminiExchange({
    provider: 'gemini',
    session_id: 'sess-gem-1',
    route: '/v1beta/models/gemini-2.5-flash:generateContent',
    request: {
      payload: {
        contents: [
          { role: 'user', parts: [{ text: 'status' }] },
          { role: 'model', parts: [{ functionCall: { name: 'git_status', args: {} } }] },
          { role: 'user', parts: [{ functionResponse: { name: 'git_status', response: { output: 'clean' } } }] },
        ],
      },
    },
    response: { payload: { candidates: [{ content: { parts: [{ text: 'Clean.' }] } }] } },
  });

  const t1CallId = turn1.response.payload.output[0].call_id;
  const t2Out = turn2.request.payload.input.find((i) => i.type === 'function_call_output');
  assert.equal(t2Out.call_id, t1CallId);

  // History function_call item present so evidenceFor resolves source_call
  const t2Call = turn2.request.payload.input.find((i) => i.type === 'function_call');
  assert.equal(t2Call.call_id, t1CallId);
  const ev = evidenceFor(turn2.request.payload, 'ex-2');
  const toolItem = ev.find((e) => e.kind === 'tool result');
  assert.equal(toolItem.source_call.name, 'git_status');

  // Reordered object keys keep the exact same call_id
  const a = normalizeGeminiExchange({
    provider: 'gemini',
    session_id: 'sess-gem-2',
    route: '/v1beta/models/gemini-2.5-flash:generateContent',
    request: { payload: { contents: [{ role: 'user', parts: [{ text: 'go' }] }] } },
    response: { payload: { candidates: [{ content: { parts: [{ functionCall: { name: 'read_file', args: { a: 1, b: 2 } } }] } }] } },
  });
  const b = normalizeGeminiExchange({
    provider: 'gemini',
    session_id: 'sess-gem-2',
    route: '/v1beta/models/gemini-2.5-flash:generateContent',
    request: {
      payload: {
        contents: [
          { role: 'user', parts: [{ text: 'go' }] },
          { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { b: 2, a: 1 } } }] },
          { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { output: 'ok' } } }] },
        ],
      },
    },
    response: { payload: { candidates: [{ content: { parts: [{ text: 'Done.' }] } }] } },
  });
  assert.equal(
    b.request.payload.input.find((i) => i.type === 'function_call_output').call_id,
    a.response.payload.output[0].call_id,
  );
});
