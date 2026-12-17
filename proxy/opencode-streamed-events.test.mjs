import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeOpenCodeExchange } from './opencode-adapter.mjs';

test('normalizeOpenCodeExchange preserves assistant text and tool_calls from events even without stream: true', () => {
  const row = {
    provider: 'openai',
    request: { payload: { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] } },
    response: {
      payload: {
        events: [
          {
            choices: [
              {
                index: 0,
                delta: {
                  content: 'hi',
                  tool_calls: [
                    { index: 0, id: 'c1', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ cmd: 'ls' }) } },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          },
        ],
      },
    },
  };

  const out = normalizeOpenCodeExchange(row).response.payload;
  assert.equal(out.status, 'completed');
  assert.equal(out.output.length, 2);
  assert.equal(out.output[0].type, 'message');
  assert.equal(out.output[0].content, 'hi');
  assert.equal(out.output[1].type, 'function_call');
  assert.equal(out.output[1].name, 'bash');
});
