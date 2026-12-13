import test from 'node:test';
import assert from 'node:assert/strict';
import { readTraces } from './trace-view.mjs';

// A read-only call must not clear a claim. `str_replace_editor` covers both
// reads and writes, so the tool name alone cannot say a file was written; the
// call's category can (#553 review).
const viewRows = () => [
  { span_id: 'first', trace_id: 'trace-553-view', session_id: 'session-553-view', provider: 'test',
    timestamp: '2026-01-01T00:00:00Z', completed_at: '2026-01-01T00:00:01Z', promptTitle: 'read',
    request: { payload: { model: 'test', input: [] } },
    response: { payload: { output: [{ type: 'function_call', call_id: 'call', name: 'str_replace_editor',
      arguments: JSON.stringify({ command: 'view', path: 'src/app.js' }) }] } } },
  { span_id: 'second', trace_id: 'trace-553-view', session_id: 'session-553-view', provider: 'test',
    timestamp: '2026-01-01T00:00:03Z', completed_at: '2026-01-01T00:00:04Z', promptTitle: 'edit',
    // The successful result of that call, voided but present, as a later
    // request carries it.
    request: { payload: { model: 'test', input: [
      { type: 'function_call_output', call_id: 'call', output: 'Here is /src/app.js:\n\nconst a = 1;' },
    ] } },
    response: { payload: { output: [{ type: 'message', content: 'Updated `src/app.js`.' }] } } },
];

test('a successful view of a file does not clear the claim (#553 review)', async () => {
  // The snapshot says `src/app.js` did not change. Reading it is not writing
  // it, so the claim must stay flagged: `view` is a `read` call.
  const db = {
    exchangeRows: async () => viewRows(), divergence: async () => [], descendants: async () => [],
    snapshotsForCalls: async () => new Map([['call', { taken_at: '2026-01-01T00:00:02Z', changes: [{ path: 'src/other.js' }] }]]),
  };
  const [trace] = await readTraces(db, { includeHistory: true });
  const view = trace.callVerifications.find((call) => call.call_id === 'call');
  assert.equal(view.category, 'read', 'a view is a read call');
  assert.equal(view.succeeded, true, 'the view succeeded, which is why the name alone was not enough');
  assert.deepEqual(trace.events.find((event) => event.title === 'Model answer').fileClaims,
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
});

test('ordinary text does not corroborate an edit even when the trace reports success (#553 review)', async () => {
  // `callVerifications` still carries the reported `succeeded` flag, but that
  // alone is inferred from non-error text. Native corroboration requires a
  // captured result that explicitly states success, so this claim stays
  // flagged rather than being cleared by an ambiguous result.
  const rows = viewRows().map((row) => ({ ...row, trace_id: 'trace-553-succ', session_id: 'session-553-succ' }));
  rows[0].response.payload.output[0].arguments = JSON.stringify({ command: 'str_replace', path: 'src/app.js' });
  // No `toolCallContexts` at all: the trace has to work the outcome out itself.
  const db = {
    exchangeRows: async () => rows, divergence: async () => [], descendants: async () => [],
    snapshotsForCalls: async () => new Map([['call', { taken_at: '2026-01-01T00:00:02Z', changes: [{ path: 'src/other.js' }] }]]),
  };
  const [trace] = await readTraces(db, { includeHistory: true });
  const call = trace.callVerifications.find((entry) => entry.call_id === 'call');
  assert.equal(call.succeeded, true, 'the call list carries whether the call worked');
  assert.deepEqual(trace.events.find((event) => event.title === 'Model answer').fileClaims,
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
});

test('a named write tool is placed as a write, not left unplaced', async () => {
  // `create_file` is corroborating evidence now that the tool's category is
  // what decides, so it has to have one: an unplaced call is not a known write.
  const { callCategory } = await import('./call-category.mjs');
  assert.equal(callCategory('create_file', { path: 'src/app.js' }).category, 'write');
  assert.equal(callCategory('write_file', { path: 'src/app.js' }).category, 'write');
  assert.equal(callCategory('edit_file', { path: 'src/app.js' }).category, 'edit');
});
