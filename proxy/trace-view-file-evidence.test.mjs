import test from 'node:test';
import assert from 'node:assert/strict';
import { readTraces } from './trace-view.mjs';

test('runtime file evidence verifies a file claim when no snapshot was taken (#553)', async () => {
  const request = { payload: { model: 'test', input: [] } };
  const rows = [
    { span_id: 'first', trace_id: 'trace-553', session_id: 'session-553', provider: 'test',
      timestamp: '2026-01-01T00:00:00Z', completed_at: '2026-01-01T00:00:01Z', promptTitle: 'edit', request,
      response: { payload: { output: [{ type: 'function_call', call_id: 'call', name: 'Write', arguments: '{}' }] } } },
    { span_id: 'second', trace_id: 'trace-553', session_id: 'session-553', provider: 'test',
      timestamp: '2026-01-01T00:00:03Z', completed_at: '2026-01-01T00:00:04Z', promptTitle: 'edit', request,
      response: { payload: { output: [{ type: 'message', content: 'Updated `src/app.js`.' }] } } },
  ];
  // No snapshots at all, but the kernel recorded the write for that call.
  const db = {
    exchangeRows: async () => rows, divergence: async () => [], descendants: async () => [],
    snapshotsForCalls: async () => new Map(),
    fileTargetsForCalls: async () => new Map([['call', [
      { target_role: 'write', supplied_path: 'src/app.js', observed_path: 'src/app.js', outcome: 'succeeded' },
    ]]]),
  };
  const [trace] = await readTraces(db, { includeHistory: true });
  const answer = trace.events.find((event) => event.title === 'Model answer');
  assert.equal(answer.fileClaims, undefined, 'a claim the runtime evidence corroborates is not flagged');

});

test('runtime file evidence for another file still flags the claim (#553)', async () => {
  const rows = [
    { span_id: 'first', trace_id: 'trace-553-mismatch', session_id: 'session-553-mismatch', provider: 'test',
      timestamp: '2026-01-01T00:00:00Z', completed_at: '2026-01-01T00:00:01Z', promptTitle: 'edit',
      request: { payload: { model: 'test', input: [] } },
      response: { payload: { output: [{ type: 'function_call', call_id: 'call', name: 'Write', arguments: '{}' }] } } },
    { span_id: 'second', trace_id: 'trace-553-mismatch', session_id: 'session-553-mismatch', provider: 'test',
      timestamp: '2026-01-01T00:00:03Z', completed_at: '2026-01-01T00:00:04Z', promptTitle: 'edit',
      request: { payload: { model: 'test', input: [] } },
      response: { payload: { output: [{ type: 'message', content: 'Updated `src/app.js`.' }] } } },
  ];
  const db = {
    exchangeRows: async () => rows, divergence: async () => [], descendants: async () => [],
    snapshotsForCalls: async () => new Map(),
    fileTargetsForCalls: async () => new Map([['call', [
      { target_role: 'write', supplied_path: 'src/other.js', observed_path: 'src/other.js', outcome: 'succeeded' },
    ]]]),
  };
  const [trace] = await readTraces(db, { includeHistory: true });
  assert.deepEqual(trace.events.find((event) => event.title === 'Model answer').fileClaims,
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
});
