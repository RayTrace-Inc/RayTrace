import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeOpenCodeExchange } from './opencode-adapter.mjs';

test('normalizes Chat Completions error payloads without choices and error SSE events', () => {
  const nonStreamErr = normalizeOpenCodeExchange({
    provider: 'openai',
    route: '/v1/chat/completions',
    request: { payload: { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] } },
    response: { status: 200, payload: { error: { message: 'rate limit', type: 'rate_limit_error' } } },
  });
  assert.equal(nonStreamErr.response.payload.status, 'failed');
  assert.deepEqual(nonStreamErr.response.payload.output, []);
  assert.equal(nonStreamErr.request.payload.input[0].content, 'hi');

  const streamErr = normalizeOpenCodeExchange({
    provider: 'openrouter',
    route: '/v1/chat/completions',
    request: { payload: { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] } },
    response: { status: 200, payload: { events: [{ type: 'error', error: { message: 'overloaded' } }] } },
  });
  assert.equal(streamErr.response.payload.status, 'failed');
  assert.deepEqual(streamErr.response.payload.output, []);
});

test('normalizes bare-array Chat Completions SSE streams', () => {
  const out = normalizeOpenCodeExchange({
    provider: 'openai',
    route: '/v1/chat/completions',
    request: { payload: { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] } },
    response: { status: 200, payload: [{ choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: 'stop' }] }] },
  });
  assert.equal(out.response.payload.status, 'completed');
  assert.equal(out.response.payload.output[0].content, 'hello');
});
