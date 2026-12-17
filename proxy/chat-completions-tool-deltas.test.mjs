import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeChatCompletion } from './chat-completions.mjs';

test('normalizeChatCompletion avoids duplicating repeated tool_call id/name deltas, splits reused index calls, and accepts omitted index/type', () => {
  const repeated = normalizeChatCompletion({
    events: [
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{"command":' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'bash', arguments: '"ls"}' } }] } }] },
    ],
  });
  assert.deepEqual(repeated.output, [
    { type: 'function_call', call_id: 'call_1', name: 'bash', arguments: '{"command":"ls"}' },
  ]);

  const reusedIndex = normalizeChatCompletion({
    events: [
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'read', arguments: '{"path":"a.txt"}' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_b', function: { name: 'read', arguments: '{"path":"b.txt"}' } }] } }] },
    ],
  });
  assert.equal(reusedIndex.output.length, 2);
  assert.deepEqual(reusedIndex.output.map((c) => c.call_id), ['call_a', 'call_b']);

  const omittedIndex = normalizeChatCompletion({
    events: [
      { choices: [{ index: 0, delta: { tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'bash', arguments: '{"command":"pwd"}' } }] } }] },
    ],
  });
  assert.deepEqual(omittedIndex.output, [
    { type: 'function_call', call_id: 'call_2', name: 'bash', arguments: '{"command":"pwd"}' },
  ]);

  const omittedType = normalizeChatCompletion({
    choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_3', function: { name: 'bash', arguments: '{}' } }] } }],
  });
  assert.deepEqual(omittedType.output, [
    { type: 'function_call', call_id: 'call_3', name: 'bash', arguments: '{}' },
  ]);
});
