import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEvidenceStore } from './evidence-store.mjs';
import { geminiStatus } from './gemini-adapter.mjs';

// A turn's status came from the HTTP code alone, so a failed answer sent with
// HTTP 200 (a refusal, a safety block, a Responses `status: "failed"`) closed
// the turn as `completed`, and search listed it as `ok`.

const T0 = 1_797_000_000_000;
let n = 0;
function exchange({ provider, route, request, response, session, at, status = 200 }) {
  n += 1;
  return {
    event_type: 'model.exchange', span_id: `span-${n}`, trace_id: `trace-${session}`, session_id: `rtp-${session.repeat(32)}`,
    session_started_at: new Date(T0).toISOString(), provider, route, method: 'POST',
    timestamp: new Date(T0 + at).toISOString(), completed_at: new Date(T0 + at + 300).toISOString(),
    request: { headers: {}, bytes: 1, sha256: `req-${n}`, payload: request },
    response: { status, headers: {}, bytes: 1, sha256: `res-${n}`, payload: response },
  };
}
const openai = (session, prompt, response, at = 0) => exchange({ provider: 'openai', route: '/v1/responses', session, at,
  request: { model: 'gpt-5', input: [{ role: 'user', type: 'message', content: prompt }] }, response });
const anthropic = (session, messages, response, at = 0) => exchange({ provider: 'anthropic', route: '/v1/messages', session, at,
  request: { model: 'claude-sonnet-5-5', messages }, response });
const gemini = (session, prompt, response, at = 0) => exchange({ provider: 'gemini', route: '/v1beta/models/gemini-2.5-pro:generateContent', session, at,
  request: { contents: [{ role: 'user', parts: [{ text: prompt }] }] }, response });

function withStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-turn-status-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return store;
}
const turnRows = (store) => store.db.prepare(`SELECT t.status, se.outcome FROM agent_turns t
  LEFT JOIN search_events se ON se.id = 'turn:' || t.id ORDER BY t.started_at_ms`).all().map((row) => ({ ...row }));

test('a failed answer sent with HTTP 200 ends the turn as failed, and search says failed', (t) => {
  const store = withStore(t);
  store.recordExchange(openai('a', 'q1', { status: 'failed', error: { code: 'server_error', message: 'boom' }, output: [] }));
  store.recordExchange(anthropic('b', [{ role: 'user', content: 'q2' }], { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'I can’t help with that.' }], stop_reason: 'refusal' }));
  store.recordExchange(gemini('c', 'q3', { candidates: [{ finishReason: 'SAFETY', content: { parts: [] } }] }));
  store.recordExchange(gemini('d', 'q4', { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }));
  assert.deepEqual(turnRows(store), Array(4).fill({ status: 'failed', outcome: 'failed' }));
  assert.equal(store.search({ q: 'kind:turn failed' }).total, 4);
});

test('answers that completed, or were only cut off, keep their status', (t) => {
  const store = withStore(t);
  store.recordExchange(openai('e', 'q5', { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'fine' }] }] }));
  store.recordExchange(anthropic('f', [{ role: 'user', content: 'q6' }], { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }));
  store.recordExchange(gemini('g', 'q7', { candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'hi' }] } }] }));
  store.recordExchange(anthropic('h', [{ role: 'user', content: 'q8' }], { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'par' }], stop_reason: 'max_tokens' }));
  assert.deepEqual(turnRows(store), Array(4).fill({ status: 'completed', outcome: 'ok' }));
});

test('a retry that succeeds after a refusal leaves the turn completed', (t) => {
  const store = withStore(t);
  const prompt = [{ role: 'user', content: 'Summarize the log.' }];
  store.recordExchange(anthropic('i', prompt, { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'no' }], stop_reason: 'refusal' }, 0));
  assert.deepEqual(turnRows(store), [{ status: 'failed', outcome: 'failed' }]);
  store.recordExchange(anthropic('i', prompt, { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Here it is.' }], stop_reason: 'end_turn' }, 2000));
  assert.deepEqual(turnRows(store).at(-1), { status: 'completed', outcome: 'ok' });
});

test('geminiStatus: a block reason with no candidates is failed', () => {
  assert.equal(geminiStatus([{ promptFeedback: { blockReason: 'SAFETY' } }], false), 'failed');
  assert.equal(geminiStatus([{ promptFeedback: { blockReason: 'OTHER' }, usageMetadata: { promptTokenCount: 3 } }], false), 'failed');
  // Feedback that travels with real candidates doesn't override their finish reason.
  assert.equal(geminiStatus([{ promptFeedback: { safetyRatings: [] }, candidates: [{ finishReason: 'STOP' }] }], true), 'completed');
});
