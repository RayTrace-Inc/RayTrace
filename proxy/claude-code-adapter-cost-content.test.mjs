import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateCost, exchangesFromTranscript } from './claude-code-adapter.mjs';

test('estimateCost falls back to cache_creation_input_tokens when cache_creation object has no split fields', () => {
  const cost = estimateCost('claude-sonnet-4-20250514', {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 1_000_000,
    cache_creation: {},
  });
  assert.equal(cost, 3.75);

  const split = estimateCost('claude-sonnet-4-20250514', {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 1_000_000,
    cache_creation: { ephemeral_1h_input_tokens: 1_000_000 },
  });
  assert.equal(split, 6);
});

test('exchangesFromTranscript handles string assistant message.content without crashing', () => {
  const rows = exchangesFromTranscript([
    {
      type: 'user',
      sessionId: 'sess-1',
      timestamp: '2026-01-01T00:00:00.000Z',
      message: { role: 'user', content: 'hi' },
    },
    {
      type: 'assistant',
      sessionId: 'sess-1',
      requestId: 'req-1',
      timestamp: '2026-01-01T00:00:01.000Z',
      message: { id: 'msg-1', model: 'claude-sonnet-4', stop_reason: 'end_turn', content: 'hello' },
    },
  ], { final: true });

  assert.equal(rows.length, 1);
  assert.equal(rows[0].response.payload.output[0].content[0].text, 'hello');
});
