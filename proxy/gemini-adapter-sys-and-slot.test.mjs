import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeGeminiExchange } from './gemini-adapter.mjs';

test('extracts instructions from snake_case system_instruction and plain string systemInstruction', () => {
  const snakeCase = normalizeGeminiExchange({
    id: 'gem-snake',
    provider: 'gemini',
    request: {
      payload: {
        system_instruction: { parts: [{ text: 'Be concise.' }] },
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      },
    },
    response: { payload: { candidates: [{ content: { parts: [{ text: 'hello' }] }, finishReason: 'STOP' }] } },
  });
  assert.equal(snakeCase.request.payload.instructions, 'Be concise.');

  const stringForm = normalizeGeminiExchange({
    id: 'gem-str',
    provider: 'gemini',
    request: {
      payload: {
        systemInstruction: 'Stay accurate.',
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      },
    },
    response: { payload: { candidates: [{ content: { parts: [{ text: 'hello' }] }, finishReason: 'STOP' }] } },
  });
  assert.equal(stringForm.request.payload.instructions, 'Stay accurate.');
});

test('orphan functionResponse does not shift callSlot numbering for subsequent functionCalls', () => {
  const withoutOrphan = normalizeGeminiExchange({
    id: 'gem-base',
    provider: 'gemini',
    session_id: 's-slot',
    request: { payload: { contents: [] } },
    response: {
      payload: {
        candidates: [{ content: { parts: [{ functionCall: { name: 'run_shell_command', args: undefined } }] }, finishReason: 'STOP' }],
      },
    },
  });

  const withOrphan = normalizeGeminiExchange({
    id: 'gem-orphan',
    provider: 'gemini',
    session_id: 's-slot',
    request: {
      payload: {
        contents: [
          { role: 'user', parts: [{ functionResponse: { name: 'run_shell_command', response: undefined } }] },
        ],
      },
    },
    response: {
      payload: {
        candidates: [{ content: { parts: [{ functionCall: { name: 'run_shell_command', args: undefined } }] }, finishReason: 'STOP' }],
      },
    },
  });

  assert.equal(withOrphan.response.payload.output[0].call_id, withoutOrphan.response.payload.output[0].call_id);
});
