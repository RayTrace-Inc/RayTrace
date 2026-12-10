import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSseResponse } from './capture.mjs';
import { normalizeChatCompletion } from './chat-completions.mjs';
import { openEvidenceStore } from './evidence-store.mjs';
import { readTraces } from './trace-view.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sse = (chunks) => Buffer.from(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n');

test('normalizes streamed chat text and interleaved tool deltas without losing the original frames', () => {
  const chunks = [
    { choices: [{ index: 0, delta: { content: 'Hello ', tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read', arguments: '{"path":' } }] } }] },
    { choices: [{ index: 1, delta: { content: 'other choice' } }, { index: 0, delta: { content: 'world', tool_calls: [{ index: 0, function: { arguments: '"a"}' } }, { index: 1, id: 'call_b', function: { name: 'run', arguments: '{}' } }] } }] },
    { choices: [], usage: { prompt_tokens: 5, completion_tokens: 4 } },
  ];
  const parsed = parseSseResponse(sse(chunks));
  const result = normalizeChatCompletion(parsed);
  assert.deepEqual(result.events, chunks);
  assert.deepEqual(result.output, [
    { type: 'message', role: 'assistant', content: 'Hello world' },
    { type: 'function_call', call_id: 'call_a', name: 'read', arguments: '{"path":"a"}' },
    { type: 'function_call', call_id: 'call_b', name: 'run', arguments: '{}' },
  ]);
});

test('chat responses persist as visible model answers and tool proposals', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'raytrace-chat-'));
  const store = openEvidenceStore(join(directory, 'evidence.db'));
  try {
    const original = { id: 'chat-1', choices: [{ index: 0, message: { role: 'assistant', content: 'Checking', tool_calls: [
      { id: 'call-1', type: 'function', function: { name: 'bash', arguments: '{"command":"pwd"}' } },
    ] } }] };
    const now = new Date().toISOString();
    store.recordExchange({ event_type: 'model.exchange', span_id: 'exchange-1', session_id: 'session-1', timestamp: now, completed_at: now,
      provider: 'openai', route: '/v1/chat/completions', method: 'POST',
      request: { payload: { model: 'example', messages: [{ role: 'user', content: 'Where am I?' }] } },
      response: { status: 200, payload: normalizeChatCompletion(original) } });
    const [trace] = await readTraces(store, { includeHistory: true });
    assert.equal(trace.promptRaw, 'Where am I?');
    assert.ok(trace.events.some((event) => event.title === 'Model answer'));
    assert.ok(trace.events.some((event) => event.title === 'Tool call: bash'));
    assert.equal(trace.callVerifications[0].call_id, 'call-1');
    assert.deepEqual(store.exchangeRows({ history: true })[0].response.payload.choices, original.choices);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('leaves unrelated and malformed payloads unchanged', () => {
  assert.equal(normalizeChatCompletion(null), null);
  const error = { error: { message: 'no' } };
  assert.equal(normalizeChatCompletion(error), error);
  assert.deepEqual(normalizeChatCompletion({ choices: {} }), { choices: {} });
  assert.deepEqual(normalizeChatCompletion({ stream: true, events: [null, { choices: {} }] }).output, []);
  assert.deepEqual(normalizeChatCompletion({ choices: [{ message: { content: null, tool_calls: [{ type: 'function' }] } }] }).output, []);
});

test('chat tool results link to their session call without changing the recorded messages', () => {
  const directory = mkdtempSync(join(tmpdir(), 'raytrace-chat-result-'));
  const store = openEvidenceStore(join(directory, 'evidence.db'));
  const exchange = (span, session, timestamp, messages, output) => ({
    span_id: span, session_id: session, timestamp, completed_at: timestamp,
    provider: 'openai', route: '/v1/chat/completions', method: 'POST',
    request: { payload: { model: 'example', messages } },
    response: { status: 200, payload: { output } },
  });
  try {
    const call = { type: 'function_call', call_id: 'same-id', name: 'terminal', arguments: '{}' };
    const prompt = [{ role: 'user', content: 'run the command' }];
    store.recordExchange(exchange('a', 'session-a', '2026-01-01T00:00:00Z', prompt, [call]));
    store.recordExchange(exchange('b', 'session-b', '2026-01-01T00:00:01Z', prompt, [call]));
    const result = { role: 'tool', tool_call_id: 'same-id', content: 'command output' };
    const messages = [...prompt, result];
    store.recordExchange(exchange('c', 'session-a', '2026-01-01T00:00:02Z', messages, []));
    assert.deepEqual(store.toolCallResult('same-id', { exchangeId: 'a' }), result);
    assert.equal(store.toolCallResult('same-id', { exchangeId: 'b' }), null);
    assert.deepEqual(store.exchangeRows({ history: true }).find((row) => row.span_id === 'c').request.payload.messages, messages);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('chat completions with choices persist tool results, reported divergence, and search outcomes when normalized to input', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'raytrace-chat-normalized-result-'));
  const store = openEvidenceStore(join(directory, 'evidence.db'));
  const sessionId = 'rtp-' + '12'.repeat(16);
  const t1 = '2026-12-10T01:00:00.000Z';
  const t2 = '2026-12-10T01:00:02.000Z';
  try {
    const toolCall = { id: 'call_chat_1', type: 'function', function: { name: 'bash', arguments: '{"command":"npm test"}' } };
    const toolResult = { role: 'tool', tool_call_id: 'call_chat_1', content: 'Wall time: 0.2 seconds\nProcess exited with code 1\nOutput:\nFAIL' };
    store.recordExchange({
      event_type: 'model.exchange',
      span_id: 'ex_chat_1',
      session_id: sessionId,
      session_started_at: t1,
      timestamp: t1,
      completed_at: t1,
      provider: 'openrouter',
      route: '/v1/chat/completions',
      method: 'POST',
      request: { payload: { model: 'qwen/qwen3-coder', messages: [{ role: 'user', content: 'run tests' }] } },
      response: { status: 200, payload: { choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [toolCall] } }] } },
    });
    store.recordExchange({
      event_type: 'model.exchange',
      span_id: 'ex_chat_2',
      session_id: sessionId,
      session_started_at: t1,
      timestamp: t2,
      completed_at: t2,
      provider: 'openrouter',
      route: '/v1/chat/completions',
      method: 'POST',
      request: {
        payload: {
          model: 'qwen/qwen3-coder',
          messages: [
            { role: 'user', content: 'run tests' },
            { role: 'assistant', content: null, tool_calls: [toolCall] },
            toolResult,
          ],
        },
      },
      response: { status: 200, payload: { choices: [{ index: 0, message: { role: 'assistant', content: 'The test failed.' } }] } },
    });

    assert.deepEqual(store.toolCallResult('call_chat_1', { exchangeId: 'ex_chat_1', sessionId }), toolResult);
    assert.deepEqual(store.toolCallContexts(['call_chat_1']).get('call_chat_1')?.result, toolResult);
    const ctxRow = store.db.prepare("SELECT kind, external_call_id FROM agent_context_items WHERE exchange_id = 'ex_chat_2' AND role = 'tool'").get();
    assert.deepEqual({ ...ctxRow }, { kind: 'tool_result', external_call_id: 'call_chat_1' });

    const [candidate] = store.candidatesInWindow(Date.parse(t1) - 1000, Date.parse(t2) + 1000, { sessionId });
    assert.equal(candidate.window_end, Date.parse(t2));

    const started = store.recordProcessStart({
      containerId: 'c'.repeat(64),
      projectId: sessionId,
      raw: { event_id: 1, kind: 'exec_succeeded', pid: 401, ppid: 1, process_start_ns: '1000', timestamp_ns: '1000', argv: ['/bin/sh', '-c', 'npm test'] },
      startedMs: Date.parse(t1),
    });
    store.attribute({ toolCallId: candidate.call_id, eventId: started.eventId, method: 'window', score: 1 });
    store.recordProcessExit({
      containerId: 'c'.repeat(64),
      raw: { event_id: 2, kind: 'process_exit', pid: 401, process_start_ns: '1000', timestamp_ns: '2000', exit_code: 0 },
      exit_code: 0,
      endedMs: Date.parse(t1) + 200,
    });

    const [trace] = await readTraces(store, { includeHistory: true, evidence: true });
    assert.equal(trace.callVerifications[0].reported_check, 'exit_code_differs');
    const searchHits = store.search({ q: 'reported:failed observed:ok' });
    assert.equal(searchHits.total, 1);
    assert.equal(searchHits.hits[0].external_call_id, 'call_chat_1');
    assert.equal(searchHits.hits[0].reported_check, 'exit_code_differs');
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
