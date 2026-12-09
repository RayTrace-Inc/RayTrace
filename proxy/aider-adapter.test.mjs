import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeAiderExchange } from './aider-adapter.mjs';
import { normalizeChatCompletion } from './chat-completions.mjs';

test('Aider function-call edits use RayTrace Edit tool-call names and retain their arguments', () => {
  const sample = {
    id: 'chatcmpl-aider-sample',
    choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [
      { id: 'call-edit-1', type: 'function', function: { name: 'replace_lines', arguments: '{"explanation":"Update example","edits":[{"path":"src/example.mjs","original_lines":["old"],"updated_lines":["new"]}]}' } },
      { id: 'call-other-1', type: 'function', function: { name: 'other_tool', arguments: '{}' } },
    ] } }],
  };
  const adapted = normalizeAiderExchange(normalizeChatCompletion(sample));
  assert.deepEqual(adapted.output, [
    { type: 'function_call', call_id: 'call-edit-1', name: 'Edit', arguments: '{"explanation":"Update example","edits":[{"path":"src/example.mjs","original_lines":["old"],"updated_lines":["new"]}]}' },
    { type: 'function_call', call_id: 'call-other-1', name: 'other_tool', arguments: '{}' },
  ]);
  assert.equal(sample.choices[0].message.tool_calls[0].function.name, 'replace_lines', 'the captured provider response remains intact');
});

test('ordinary Chat Completions without Aider edit calls are unchanged', () => {
  const sample = { choices: [{ message: { role: 'assistant', content: 'hello' } }] };
  assert.equal(normalizeAiderExchange(sample), sample);
});

test('streamed Chat Completions function calls are mapped after the stream is assembled', () => {
  const sample = { stream: true, events: [{ choices: [{ index: 0, delta: { tool_calls: [
    { index: 0, id: 'call-edit-stream', type: 'function', function: { name: 'replace_lines', arguments: '{"edits":[]}' } },
  ] } }] }] };
  const adapted = normalizeAiderExchange(normalizeChatCompletion(sample));
  assert.equal(adapted.output[0].name, 'Edit');
  assert.equal(adapted.output[0].call_id, 'call-edit-stream');
});

test('legacy Aider function_call edits are recorded with a stable RayTrace call id', () => {
  const sample = { id: 'chatcmpl-legacy', choices: [{ message: { role: 'assistant', function_call: {
    name: 'replace_lines', arguments: '{"edits":[{"path":"src/a.mjs"}]}'
  } } }] };
  const adapted = normalizeAiderExchange(normalizeChatCompletion(sample));
  assert.deepEqual(adapted.output, [{ type: 'function_call', call_id: 'chatcmpl-legacy-replace_lines-0',
    name: 'Edit', arguments: '{"edits":[{"path":"src/a.mjs"}]}' }]);
});
