import test from 'node:test';
import assert from 'node:assert/strict';
import { readTraces } from './trace-view.mjs';

test('readTraces preserves wire vs claude-code transcript mirror evidence across turns in the same session', async () => {
  const callId = 'toolu_wire_mirror_01';
  const snapshot = {
    commit: 'abc123def456',
    changed: true,
    changes: [{ path: 'multi2.txt', status: 'A', added: 3, removed: 0 }],
  };
  const rows = [
    {
      span_id: 'ex_wire_1',
      trace_id: 'turn_wire',
      session_id: 'rtp-session-1',
      provider: 'anthropic',
      route: '/v1/messages?beta=true',
      timestamp: '2026-12-13T09:10:02.000Z',
      completed_at: '2026-12-13T09:10:03.000Z',
      promptTitle: 'wire turn',
      request: { payload: { model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'write multi2.txt' }] } },
      response: { payload: { content: [{ type: 'tool_use', id: callId, name: 'Bash', input: { command: 'printf "a\\n" > multi2.txt' } }] } },
    },
    {
      span_id: 'ex_wire_2',
      trace_id: 'turn_wire',
      session_id: 'rtp-session-1',
      provider: 'anthropic',
      route: '/v1/messages?beta=true',
      timestamp: '2026-12-13T09:10:04.000Z',
      completed_at: '2026-12-13T09:10:05.000Z',
      promptTitle: 'wire turn',
      request: {
        payload: {
          model: 'claude-sonnet-4-5',
          messages: [
            { role: 'user', content: 'write multi2.txt' },
            { role: 'assistant', content: [{ type: 'tool_use', id: callId, name: 'Bash', input: { command: 'printf "a\\n" > multi2.txt' } }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: 'ok' }] },
          ],
        },
      },
      response: { payload: { content: [{ type: 'text', text: 'Done writing multi2.txt.' }] } },
    },
    {
      span_id: 'ex_mirror_1',
      trace_id: 'turn_mirror',
      session_id: 'rtp-session-1',
      provider: 'claude-code',
      route: '/claude-code/v1/messages',
      timestamp: '2026-12-13T09:10:02.050Z',
      completed_at: '2026-12-13T09:10:03.050Z',
      promptTitle: 'mirror turn',
      request: { payload: { model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'write multi2.txt' }] } },
      response: { payload: { content: [{ type: 'tool_use', id: callId, name: 'Bash', input: { command: 'printf "a\\n" > multi2.txt' } }] } },
    },
    {
      span_id: 'ex_mirror_2',
      trace_id: 'turn_mirror',
      session_id: 'rtp-session-1',
      provider: 'claude-code',
      route: '/claude-code/v1/messages',
      timestamp: '2026-12-13T09:10:04.050Z',
      completed_at: '2026-12-13T09:10:05.050Z',
      promptTitle: 'mirror turn',
      request: {
        payload: {
          model: 'claude-sonnet-4-5',
          messages: [
            { role: 'user', content: 'write multi2.txt' },
            { role: 'assistant', content: [{ type: 'tool_use', id: callId, name: 'Bash', input: { command: 'printf "a\\n" > multi2.txt' } }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: 'ok' }] },
          ],
        },
      },
      response: { payload: { content: [{ type: 'text', text: 'Done writing multi2.txt.' }] } },
    },
  ];
  const db = {
    exchangeRows: async () => rows,
    divergence: async () => [
      { span_id: 'ex_wire_1', output_index: 0, call_id: callId, outcome: 'executed', pid: 101, kernel_confirmed: 1, status: 'completed', exit_code: 0 },
      { span_id: 'ex_mirror_1', output_index: 0, call_id: callId, outcome: 'executed', pid: 101, kernel_confirmed: 1, status: 'completed', exit_code: 0 },
    ],
    descendants: async () => [],
    snapshotsForCalls: async () => new Map([[callId, snapshot]]),
    activityFactsForCalls: async () => new Map([[callId, [{ kind: 'network', subject: 'example.com:443' }]]]),
  };

  const traces = await readTraces(db, { includeHistory: true, includeActivity: true });
  const wireTrace = traces.find((t) => t.id === 'turn_wire');
  const mirrorTrace = traces.find((t) => t.id === 'turn_mirror');
  assert.ok(wireTrace && mirrorTrace);

  for (const trace of [wireTrace, mirrorTrace]) {
    assert.deepEqual(trace.callVerifications[0].snapshot, snapshot);
    assert.deepEqual(trace.callVerifications[0].network, ['example.com:443']);
    assert.ok(trace.events.some((e) => e.title === 'Tool result: Bash'), `${trace.id} keeps tool name on result`);
  }
});

test('readTraces still collapses genuine reused call_id collisions within the same capture plane', async () => {
  const make = (spanId, traceId, provider = 'anthropic') => ({
    span_id: spanId,
    trace_id: traceId,
    session_id: 'rtp-session-dup',
    provider,
    route: provider === 'claude-code' ? '/claude-code/v1/messages' : '/v1/messages',
    timestamp: '2026-12-13T09:10:02.000Z',
    promptTitle: 'dup turn',
    request: { payload: { input: [] } },
    response: { payload: { output: [{ type: 'function_call', call_id: 'reused_same_plane', name: 'Bash', arguments: '{}' }] } },
  });
  const rows = [make('ex_1', 't_1', 'anthropic'), make('ex_2', 't_2', 'anthropic')];
  const db = {
    exchangeRows: async () => rows,
    divergence: async () => [],
    descendants: async () => [],
    snapshotsForCalls: async () => new Map([['reused_same_plane', { changed: true, changes: [{ path: 'wrong.js' }] }]]),
    toolCallResult: async () => ({ output: 'should stay hidden' }),
  };
  const traces = await readTraces(db, { includeHistory: true });
  assert.ok(traces.every((t) => t.callVerifications[0].snapshot === null));
  assert.ok(traces.every((t) => !t.events.some((e) => e.title.startsWith('Tool result:'))));
});
