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
  // This is the case the review caught: a Bash call wrote another file and got
  // targets, while the edit the model describes has no target of its own and no
  // snapshot was taken. Nothing contradicts the claim, so nothing is flagged —
  // the old version warned here and called a real edit a lie.
  assert.equal(trace.events.find((event) => event.title === 'Model answer').fileClaims, undefined);

  // With a snapshot that does not list the file, the claim is flagged again:
  // a snapshot is the evidence allowed to contradict.
  db.snapshotsForCalls = async () => new Map([['call', { taken_at: '2026-01-01T00:00:02Z', changes: [{ path: 'src/other.js' }] }]]);
  const [withSnapshot] = await readTraces({ ...db, exchangeRows: async () => rows.map((row) => ({
    ...row, trace_id: 'trace-553-snap', session_id: 'session-553-snap',
    request: { payload: { model: 'test', input: [] } },
    response: { payload: { output: JSON.parse(JSON.stringify(row.response.payload.output)) } },
  })) }, { includeHistory: true });
  assert.deepEqual(withSnapshot.events.find((event) => event.title === 'Model answer').fileClaims,
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
});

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
    fileTargetsForCalls: async () => new Map(),
    snapshotsForCalls: async () => new Map([['call', { taken_at: '2026-01-01T00:00:02Z', changes: [{ path: 'src/other.js' }] }]]),
  };
  const [trace] = await readTraces(db, { includeHistory: true });
  const view = trace.callVerifications.find((call) => call.call_id === 'call');
  assert.equal(view.category, 'read', 'a view is a read call');
  assert.equal(view.succeeded, true, 'the view succeeded, which is why the name alone was not enough');
  assert.deepEqual(trace.events.find((event) => event.title === 'Model answer').fileClaims,
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
});

test('a successful edit is corroborated even when no store kept the result (#553 review)', async () => {
  // `callVerifications` carries `succeeded` itself. It did not before this
  // change: the field only existed on `trace.evidence`, so the native-path
  // branch never fired and a real `Edit` with a snapshot that predates it was
  // reported as a lie. Both halves of that are asserted here.
  const rows = viewRows().map((row) => ({ ...row, trace_id: 'trace-553-succ', session_id: 'session-553-succ' }));
  rows[0].response.payload.output[0].arguments = JSON.stringify({ command: 'str_replace', path: 'src/app.js' });
  // No `toolCallContexts` at all: the trace has to work the outcome out itself.
  const db = {
    exchangeRows: async () => rows, divergence: async () => [], descendants: async () => [],
    fileTargetsForCalls: async () => new Map(),
    snapshotsForCalls: async () => new Map([['call', { taken_at: '2026-01-01T00:00:02Z', changes: [{ path: 'src/other.js' }] }]]),
  };
  const [trace] = await readTraces(db, { includeHistory: true });
  const call = trace.callVerifications.find((entry) => entry.call_id === 'call');
  assert.equal(call.succeeded, true, 'the call list carries whether the call worked');
  assert.equal(trace.events.find((event) => event.title === 'Model answer').fileClaims, undefined);
});

test('a named write tool is placed as a write, not left unplaced', async () => {
  // `create_file` is corroborating evidence now that the tool's category is
  // what decides, so it has to have one: an unplaced call is not a known write.
  const { callCategory } = await import('./call-category.mjs');
  assert.equal(callCategory('create_file', { path: 'src/app.js' }).category, 'write');
  assert.equal(callCategory('write_file', { path: 'src/app.js' }).category, 'write');
  assert.equal(callCategory('edit_file', { path: 'src/app.js' }).category, 'edit');
});

test('OpenCode, Gemini, and Hermes native file writers are not downgraded to in_agent without observation', async () => {
  const mkRows = (toolName, args) => ([
    {
      span_id: `ex-${toolName}-1`,
      trace_id: `tr-${toolName}`,
      session_id: 'rtp-' + '7'.repeat(32),
      provider: 'openai',
      route: '/v1/chat/completions',
      timestamp: '2026-12-13T18:00:00Z',
      completed_at: '2026-12-13T18:00:01Z',
      promptTitle: 'Edit files',
      request: { payload: { model: 'qwen3', messages: [{ role: 'user', content: 'Edit files' }] } },
      response: { payload: { status: 'completed', output: [{ type: 'function_call', call_id: `c-${toolName}`, name: toolName, arguments: JSON.stringify(args) }] } },
    },
    {
      span_id: `ex-${toolName}-2`,
      trace_id: `tr-${toolName}`,
      session_id: 'rtp-' + '7'.repeat(32),
      provider: 'openai',
      route: '/v1/chat/completions',
      timestamp: '2026-12-13T18:00:02Z',
      completed_at: '2026-12-13T18:00:03Z',
      promptTitle: 'Edit files',
      request: {
        payload: {
          model: 'qwen3',
          messages: [
            { role: 'user', content: 'Edit files' },
            { type: 'function_call', call_id: `c-${toolName}`, name: toolName, arguments: JSON.stringify(args) },
            { type: 'function_call_output', call_id: `c-${toolName}`, output: 'ok' },
          ],
        },
      },
      response: { payload: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Done.' }] }] } },
    },
  ]);

  for (const [toolName, args, expectedStatus] of [
    ['write_file', { path: 'src/a.js', content: 'x' }, null],
    ['edit_file', { file_path: 'src/a.js', content: 'x' }, null],
    ['create_file', { path: 'src/a.js', content: 'x' }, null],
    ['patch', { path: 'src/a.js', diff: '' }, null],
    ['str_replace_editor', { command: 'str_replace', path: 'src/a.js' }, null],
    ['str_replace_editor', { command: 'view', path: 'src/a.js' }, 'in_agent'],
  ]) {
    const rows = mkRows(toolName, args);
    const db = {
      exchangeRows: async () => rows,
      divergence: async () => [],
      descendants: async () => [],
      fileTargetsForCalls: async () => new Map(),
      snapshotsForCalls: async () => new Map(),
    };
    const [trace] = await readTraces(db, { includeHistory: true });
    const call = trace.callVerifications[0];
    assert.equal(call.status, expectedStatus, `${toolName} (${JSON.stringify(args)}) status`);
  }
});
