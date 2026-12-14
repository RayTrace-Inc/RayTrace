// `readTraces` must not crash in `toolKind` when backfilling a tool result
// for a tool call item whose `name` is missing.

import test from 'node:test';
import assert from 'node:assert/strict';

import { readTraces } from './trace-view.mjs';

test('readTraces backfills tool result for nameless tool call without throwing', async () => {
  const db = {
    exchangeRows: async () => [{
      span_id: 'ex1',
      trace_id: 'tr1',
      session_id: 's1',
      provider: 'openai',
      timestamp: '2026-01-01T00:00:00Z',
      completed_at: '2026-01-01T00:00:01Z',
      request: { payload: { model: 'gpt-4o', input: [] } },
      response: { status: 200, payload: { output: [{ type: 'function_call', call_id: 'c1', arguments: '{}' }] } },
    }],
    toolCallResult: async () => ({ output: 'ok' }),
    divergence: async () => [],
    descendants: async () => [],
    snapshotsForCalls: async () => new Map(),
  };

  const traces = await readTraces(db);
  assert.equal(traces.length, 1);
  const resultEvent = traces[0].events.find((e) => e.title.startsWith('Tool result:'));
  assert.ok(resultEvent);
  assert.equal(resultEvent.title, 'Tool result: c1');
  assert.equal(resultEvent.kind, 'test');
});
