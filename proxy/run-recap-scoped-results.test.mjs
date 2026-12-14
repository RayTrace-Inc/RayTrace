import assert from 'node:assert/strict';
import test from 'node:test';

import { recapOutline } from './run-recap.mjs';

test('recapOutline preserves per-step results when call_id repeats across exchanges', () => {
  const trace = {
    id: 't-reused',
    title: 'Inspect and fix',
    provider: 'openai',
    model: 'gpt-4o',
    sandboxId: null,
    requests: [],
    events: [
      { title: 'Tool call: bash', exchange_id: 'ex1', output_index: 0, raw: JSON.stringify({ call_id: 'c1' }) },
      { title: 'Tool result: bash', exchange_id: 'ex2', output_index: 0, raw: JSON.stringify({ call_id: 'c1', output: 'ok-first' }) },
      { title: 'Tool call: bash', exchange_id: 'ex2', output_index: 0, raw: JSON.stringify({ call_id: 'c1' }) },
      { title: 'Tool result: bash', exchange_id: 'ex3', output_index: 0, raw: JSON.stringify({ call_id: 'c1', output: 'error: boom-second' }) },
    ],
    callVerifications: [
      { call_id: 'c1', exchange_id: 'ex1', output_index: 0, name: 'bash', proposed: 'ls' },
      { call_id: 'c1', exchange_id: 'ex2', output_index: 0, name: 'bash', proposed: 'cat bad' },
    ],
  };

  const outline = recapOutline(trace);
  assert.deepEqual(outline.steps[0].agent_was_told, { state: 'ok', says: 'ok-first' });
  assert.deepEqual(outline.steps[1].agent_was_told, { state: 'failed', says: 'error: boom-second' });
});

test('recapOutline reads Chat Completions tool_call_id tool results', () => {
  const trace = {
    id: 't-chat',
    title: 'Check file',
    provider: 'openai',
    model: 'gpt-4o',
    sandboxId: null,
    requests: [],
    events: [
      { title: 'Tool call: bash', exchange_id: 'ex1', output_index: 0, raw: JSON.stringify({ id: 'call_chat_1', type: 'function' }) },
      { title: 'Tool result: bash', exchange_id: 'ex2', output_index: 0, raw: JSON.stringify({ role: 'tool', tool_call_id: 'call_chat_1', content: 'chat-ok' }) },
    ],
    callVerifications: [
      { call_id: 'call_chat_1', exchange_id: 'ex1', output_index: 0, name: 'bash', proposed: 'ls' },
    ],
  };

  const outline = recapOutline(trace);
  assert.deepEqual(outline.steps[0].agent_was_told, { state: 'ok', says: 'chat-ok' });
});
