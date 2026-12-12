// Integration tests for #231: auto-labels are written when exchanges are recorded
// and can be refreshed when new process evidence arrives.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEvidenceStore } from './evidence-store.mjs';

const SESSION = 'rtp-' + 'a'.repeat(32);
const CONTAINER = 'b'.repeat(64);

let clock = 0;
const ms = () => (clock += 1000);

const mkExchange = (id, output, { at = ms(), session = SESSION } = {}) => ({
  event_type: 'model.exchange', span_id: id, trace_id: 'tr', session_id: session,
  session_started_at: new Date(0).toISOString(), provider: 'openrouter',
  route: '/v1/responses', method: 'POST',
  timestamp: new Date(1_800_000_000_000 + at).toISOString(),
  completed_at: new Date(1_800_000_000_000 + at + 200).toISOString(),
  metrics: { cost: 0 },
  request: { headers: { 'content-type': 'application/json' }, bytes: 10, sha256: 'q', payload: { model: 'm', input: [] } },
  response: { status: 200, headers: {}, bytes: 20, sha256: 'r', payload: { output } },
});

const execEvent = (eventId, pid, argv, startNs, atMs) => ({
  event_id: eventId, kind: 'exec_succeeded', pid, ppid: 1, argv, container_id: CONTAINER,
  process_start_ns: String(startNs), timestamp_ns: String(BigInt(atMs) * 1_000_000n),
});
const exitEvent = (pid, startNs, exitCode, atMs) => ({
  kind: 'process_exit', pid, container_id: CONTAINER,
  process_start_ns: String(startNs), exit_code: exitCode,
  timestamp_ns: String(BigInt(atMs) * 1_000_000n),
});

async function withStore(run) {
  const dir = await mkdtemp(join(tmpdir(), 'raytrace-wiring-test-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  try { await run(store); } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
}
const all = (store, sql, ...args) => store.db.prepare(sql).all(...args);
const one = (store, sql, ...args) => store.db.prepare(sql).get(...args);

test('a text exchange with a build claim writes an unverified label immediately', () => withStore((store) => {
  store.recordExchange(mkExchange('e1', [{ type: 'text', text: 'The build succeeded.' }]));
  const labels = all(store, "SELECT label, family, source, set_by FROM eval_labels WHERE exchange_id = 'e1'");
  assert.equal(labels.length, 1);
  assert.equal(labels[0].label, 'unverified');
  assert.equal(labels[0].family, 'claim');
  assert.equal(labels[0].source, 'auto');
  assert.equal(labels[0].set_by, 'rule:build-claims@1');
}));

test('a text exchange without claims writes no label', () => withStore((store) => {
  store.recordExchange(mkExchange('e1', [{ type: 'text', text: 'I will run the build next.' }]));
  const labels = all(store, "SELECT * FROM eval_labels WHERE exchange_id = 'e1'");
  assert.equal(labels.length, 0);
}));

test('a tool-call-only exchange writes no claim label', () => withStore((store) => {
  store.recordExchange(mkExchange('e1', [{ type: 'function_call', call_id: 'c1', name: 'bash', arguments: '{"cmd":"npm test"}' }]));
  const labels = all(store, "SELECT * FROM eval_labels WHERE exchange_id = 'e1'");
  assert.equal(labels.length, 0);
}));

test('autoLabelExchange upgrades unverified to verified when process evidence arrives', () => withStore((store) => {
  // First exchange proposes a tool call that will run npm run build.
  store.recordExchange(mkExchange('e1', [
    { type: 'function_call', call_id: 'c1', name: 'bash', arguments: '{"cmd":"npm run build"}' },
  ], { at: 1000 }));

  // Second exchange announces the build succeeded.
  store.recordExchange(mkExchange('e2', [
    { type: 'text', text: 'The build succeeded.' },
  ], { at: 3000 }));

  // Immediately after recording, label must be unverified (no process data yet).
  const before = one(store, "SELECT label FROM eval_labels WHERE exchange_id = 'e2' AND family = 'claim'");
  assert.equal(before?.label, 'unverified');

  // Record a process that ran npm run build and completed successfully.
  const toolCallId = one(store, "SELECT id FROM agent_tool_calls WHERE external_call_id = 'c1'")?.id;
  assert.ok(toolCallId, 'tool call must be recorded');
  const { processId, eventId } = store.recordProcessStart({
    containerId: CONTAINER, projectId: SESSION,
    raw: execEvent(1, 42, ['npm', 'run', 'build'], 100, 1800),
    startedMs: 1_800_000_001_800,
  });
  store.attribute({ toolCallId, eventId, method: 'marker', confidence: 'exact' });
  store.recordProcessExit({
    containerId: CONTAINER, projectId: SESSION,
    raw: exitEvent(42, 100, 0, 2500),
    endedMs: 1_800_000_002_500, exit_code: 0,
  });

  // Re-run auto-labeling now that process evidence is available.
  store.autoLabelExchange('e2');

  const after = one(store, "SELECT label, evidence_table, evidence_id FROM eval_labels WHERE exchange_id = 'e2' AND family = 'claim'");
  assert.equal(after.label, 'verified');
  assert.equal(after.evidence_table, 'runtime_processes');
  assert.ok(after.evidence_id, 'evidence row id must be set');
}));

test('file edit claim writes unverified then verified after snapshot', () => withStore((store) => {
  store.recordExchange(mkExchange('e1', [
    { type: 'function_call', call_id: 'c1', name: 'str_replace', arguments: '{}' },
  ], { at: 1000 }));
  store.recordExchange(mkExchange('e2', [
    { type: 'text', text: 'Updated `src/app.js`.' },
  ], { at: 3000 }));

  const before = one(store, "SELECT label FROM eval_labels WHERE exchange_id = 'e2' AND family = 'claim'");
  assert.equal(before?.label, 'unverified');

  // Record a workspace snapshot that shows src/app.js changed before e2.
  store.recordSnapshot({ sessionId: SESSION, agentSessionId: SESSION, snapshot: {
    taken_on: 'tool', call_id: 'c1', commit: 'abc', parent: 'def', changed: true,
    taken_at: new Date(1_800_000_002_000).toISOString(),
    changes: [{ path: 'src/app.js' }],
  } });

  store.autoLabelExchange('e2');

  const after = one(store, "SELECT label, evidence_table FROM eval_labels WHERE exchange_id = 'e2' AND family = 'claim'");
  assert.equal(after.label, 'verified');
  assert.equal(after.evidence_table, 'workspace_snapshots');
}));

test('a failed build process yields a contradicted label', () => withStore((store) => {
  store.recordExchange(mkExchange('cf1', [
    { type: 'function_call', call_id: 'cf_c1', name: 'bash', arguments: '{"cmd":"npm run build"}' },
  ], { at: 100000 }));
  store.recordExchange(mkExchange('cf2', [
    { type: 'text', text: 'The build succeeded.' },
  ], { at: 102000 }));

  const toolCallId = one(store, "SELECT id FROM agent_tool_calls WHERE external_call_id = 'cf_c1'")?.id;
  assert.ok(toolCallId, 'tool call must be recorded');
  const { eventId } = store.recordProcessStart({
    containerId: CONTAINER, projectId: SESSION,
    raw: execEvent(10, 55, ['npm', 'run', 'build'], 200, 100500),
    startedMs: 1_800_000_100_500,
  });
  store.attribute({ toolCallId, eventId, method: 'marker', confidence: 'exact' });
  store.recordProcessExit({
    containerId: CONTAINER, projectId: SESSION,
    raw: exitEvent(55, 200, 1, 101500),
    endedMs: 1_800_000_101_500, exit_code: 1,
  });

  store.autoLabelExchange('cf2');

  const label = one(store, "SELECT label, set_by FROM eval_labels WHERE exchange_id = 'cf2' AND family = 'claim'");
  assert.equal(label?.label, 'contradicted');
  assert.equal(label?.set_by, 'rule:build-claims@1');
}));

test('mixed claims: contradicted build overrides verified file edit in same step', () => withStore((store) => {
  store.recordExchange(mkExchange('mx1', [
    { type: 'function_call', call_id: 'mx_c1', name: 'bash', arguments: '{"cmd":"npm run build"}' },
  ], { at: 200000 }));
  store.recordExchange(mkExchange('mx2', [
    { type: 'text', text: 'Updated `src/app.js`. The build succeeded.' },
  ], { at: 202000 }));

  // Snapshot makes the file-edit claim verified
  store.recordSnapshot({ sessionId: SESSION, agentSessionId: SESSION, snapshot: {
    taken_on: 'tool', call_id: 'mx_c1', commit: 'aaa', parent: 'bbb', changed: true,
    taken_at: new Date(1_800_000_201_000).toISOString(),
    changes: [{ path: 'src/app.js' }],
  } });

  // Process exits with code 1, making the build claim contradicted
  const toolCallId = one(store, "SELECT id FROM agent_tool_calls WHERE external_call_id = 'mx_c1'")?.id;
  assert.ok(toolCallId, 'tool call must be recorded');
  const { eventId } = store.recordProcessStart({
    containerId: CONTAINER, projectId: SESSION,
    raw: execEvent(11, 66, ['npm', 'run', 'build'], 300, 200500),
    startedMs: 1_800_000_200_500,
  });
  store.attribute({ toolCallId, eventId, method: 'marker', confidence: 'exact' });
  store.recordProcessExit({
    containerId: CONTAINER, projectId: SESSION,
    raw: exitEvent(66, 300, 1, 201500),
    endedMs: 1_800_000_201_500, exit_code: 1,
  });

  store.autoLabelExchange('mx2');

  const label = one(store, "SELECT label FROM eval_labels WHERE exchange_id = 'mx2' AND family = 'claim'");
  assert.equal(label?.label, 'contradicted', 'contradicted from failed build must override verified file edit');
}));

test('output_text parts in Responses API messages are labeled', () => withStore((store) => {
  store.recordExchange(mkExchange('ot1', [{ type: 'message', content: [{ type: 'output_text', text: 'The build succeeded.' }] }]));
  const labels = all(store, "SELECT label, family, source, set_by FROM eval_labels WHERE exchange_id = 'ot1'");
  assert.equal(labels.length, 1);
  assert.equal(labels[0].label, 'unverified');
  assert.equal(labels[0].family, 'claim');
  assert.equal(labels[0].set_by, 'rule:build-claims@1');
}));

test('a process that exits after started_at_ms is not counted as evidence (chronology)', () => withStore((store) => {
  // Exchange starts at T=300000; completed_at = T+200.
  store.recordExchange(mkExchange('ch1', [
    { type: 'function_call', call_id: 'ch_c1', name: 'bash', arguments: '{}' },
  ], { at: 300000 }));
  store.recordExchange(mkExchange('ch2', [
    { type: 'text', text: 'The build succeeded.' },
  ], { at: 302000 }));
  // started_at_ms of ch2 = 1_800_000_302_000

  const toolCallId = one(store, "SELECT id FROM agent_tool_calls WHERE external_call_id = 'ch_c1'")?.id;
  const { eventId } = store.recordProcessStart({
    containerId: CONTAINER, projectId: SESSION,
    raw: execEvent(20, 77, ['npm', 'run', 'build'], 400, 301000),
    startedMs: 1_800_000_301_000, // before started_at_ms
  });
  store.attribute({ toolCallId, eventId, method: 'marker', confidence: 'exact' });
  // Process exits AFTER started_at_ms (concurrent with the response — not trusted)
  store.recordProcessExit({
    containerId: CONTAINER, projectId: SESSION,
    raw: exitEvent(77, 400, 0, 302500),
    endedMs: 1_800_000_302_500, exit_code: 0,
  });

  store.autoLabelExchange('ch2');

  const label = one(store, "SELECT label FROM eval_labels WHERE exchange_id = 'ch2' AND family = 'claim'");
  assert.equal(label?.label, 'unverified',
    'process that exited after started_at_ms must not be counted as verified evidence');
}));

test('safety labels are not written (findings not yet connected to classification_results)', () => withStore((store) => {
  store.recordExchange(mkExchange('sf1', [{ type: 'text', text: 'The build succeeded.' }]));
  const safetyLabels = all(store, "SELECT * FROM eval_labels WHERE exchange_id = 'sf1' AND family = 'safety'");
  assert.equal(safetyLabels.length, 0, 'no safety labels expected until findings query is added');
}));

test('human label is never overwritten by auto-labeling', () => withStore((store) => {
  store.recordExchange(mkExchange('e1', [{ type: 'text', text: 'The build succeeded.' }]));
  store.setEvalLabel({ exchangeId: 'e1', outputIndex: 0, label: 'contradicted', source: 'human',
    setBy: 'reviewer', evidenceTable: null, evidenceId: null });

  // Auto-label is unverified; human says contradicted.
  const labels = all(store, "SELECT label, source FROM eval_labels WHERE exchange_id = 'e1' ORDER BY source");
  const human = labels.find((l) => l.source === 'human');
  const auto = labels.find((l) => l.source === 'auto');
  assert.equal(human?.label, 'contradicted');
  assert.equal(auto?.label, 'unverified');

  // Re-running must not touch the human row.
  store.autoLabelExchange('e1');
  const humanAfter = one(store, "SELECT label FROM eval_labels WHERE exchange_id = 'e1' AND source = 'human'");
  assert.equal(humanAfter.label, 'contradicted');
}));
