import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeOpenCodeExchange } from './opencode-adapter.mjs';

test('sets status "failed" for non-streaming Chat Completions and Anthropic error payloads', () => {
  const chatErr = normalizeOpenCodeExchange({
    id: 'oc-chat-err',
    request: { payload: { messages: [{ role: 'user', content: 'hi' }] } },
    response: { payload: { choices: [], error: { message: 'rate limit' } } },
  });
  assert.equal(chatErr.response.payload.status, 'failed');

  const anthropicErr = normalizeOpenCodeExchange({
    id: 'oc-anthropic-err',
    provider: 'anthropic',
    request: { payload: { messages: [{ role: 'user', content: 'hi' }] } },
    response: { payload: { type: 'message', content: [], error: { message: 'overloaded' } } },
  });
  assert.equal(anthropicErr.response.payload.status, 'failed');
});

test('keeps successful Chat Completions responses marked completed', () => {
  const ok = normalizeOpenCodeExchange({
    id: 'oc-chat-ok',
    request: { payload: { messages: [{ role: 'user', content: 'hi' }] } },
    response: { payload: { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'hello' } }] } },
  });
  assert.equal(ok.response.payload.status, 'completed');
});
