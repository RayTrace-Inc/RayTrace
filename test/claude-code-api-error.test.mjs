import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { exchangesFromTranscript } from '../proxy/claude-code-adapter.mjs';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { readTraces } from '../proxy/trace-view.mjs';

const SID = '33333333-3333-3333-3333-333333333333';
const at = (s) => `2026-12-13T09:10:${String(s).padStart(2, '0')}.000Z`;
const cut = (n) => ({ type: 'assistant', sessionId: SID, timestamp: at(n), requestId: `req_${n}`,
  message: { id: `msg_${n}`, role: 'assistant', model: 'qwen3-audit', content: [{ type: 'text', text: 'Git branches' }], stop_reason: 'max_tokens', usage: { input_tokens: 10, output_tokens: 48 } } });
// What Claude Code writes when it gives up: its own message, not a model call.
const apiError = (n) => ({ type: 'assistant', sessionId: SID, timestamp: at(n), isApiErrorMessage: true, apiError: 'max_output_tokens',
  message: { id: `err_${n}`, role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: "API Error: Claude's response exceeded the 48 output token maximum." }], stop_reason: 'stop_sequence', usage: { input_tokens: 0, output_tokens: 0 } } });
const prompt = { type: 'user', sessionId: SID, timestamp: at(0), message: { role: 'user', content: 'Explain git branches' } };

test("Claude Code's own API error message takes the model whose call failed, not <synthetic>", () => {
  const rows = exchangesFromTranscript([prompt, cut(1), cut(2), apiError(3)], { final: true });
  assert.deepEqual(rows.map((r) => r.request.payload.model), ['qwen3-audit', 'qwen3-audit', 'qwen3-audit']);
  assert.deepEqual(rows.map((r) => r.response.payload.model), ['qwen3-audit', 'qwen3-audit', 'qwen3-audit']);
});

test('the error message is recorded as a failed call that keeps what Claude Code reported', () => {
  const [, , error] = exchangesFromTranscript([prompt, cut(1), cut(2), apiError(3)], { final: true });
  assert.equal(error.response.payload.status, 'failed');
  assert.equal(error.response.payload.error.code, 'max_output_tokens');
  assert.match(error.response.payload.error.message, /exceeded the 48 output token maximum/);
  assert.equal(error.response.payload.usage.output_tokens, 0);
  assert.equal(exchangesFromTranscript([prompt, cut(1), cut(2), apiError(3)], { final: true })[1].response.payload.status, 'incomplete');
});

test('a model that is really named <synthetic> by a call that is not an error message is left as written', () => {
  const plain = { ...apiError(3), isApiErrorMessage: undefined };
  const rows = exchangesFromTranscript([prompt, cut(1), plain], { final: true });
  assert.equal(rows[1].request.payload.model, '<synthetic>');
});

test('the prompt that ends in an API error is one turn, not two', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-apierr-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  try {
    for (const row of exchangesFromTranscript([prompt, cut(1), cut(2), apiError(3)], { final: true })) store.recordExchange(row);
    const traces = await readTraces(store, { includeHistory: true, evidence: false });
    assert.equal(traces.length, 1);
    assert.equal(traces[0].events.filter((e) => e.title.startsWith('Exchange complete')).length, 3);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
