import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { exchangesFromTranscript } from '../proxy/claude-code-adapter.mjs';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { readTraces } from '../proxy/trace-view.mjs';

const at = (s) => `2026-12-09T10:00:${String(s).padStart(2, '0')}.000Z`;
const user = (sessionId, s, content, extra = {}) => ({ type: 'user', sessionId, timestamp: at(s), message: { role: 'user', content }, ...extra });
const assistant = (sessionId, s, id, content) => ({ type: 'assistant', sessionId, timestamp: at(s), requestId: `req_${id}`,
  message: { id: `msg_${id}`, role: 'assistant', model: 'claude-sonnet-4-5', content, stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } } });
const bash = (id, command) => ({ type: 'tool_use', id, name: 'Bash', input: { command } });
const result = (id, text) => ({ type: 'tool_result', tool_use_id: id, content: text });
const boundary = (sessionId, s) => ({ type: 'system', subtype: 'compact_boundary', sessionId, timestamp: at(s), compactMetadata: { trigger: 'auto', preTokens: 1000 } });
const summary = (sessionId, s) => user(sessionId, s, 'This session is being continued from a previous conversation that ran out of context.', { isCompactSummary: true });

/** A turn that is compacted mid-task: the work after the boundary answers the same prompt. */
const compactedTurn = (sessionId) => [
  user(sessionId, 0, 'Fix the failing test'),
  assistant(sessionId, 1, 'a1', [bash('toolu_1', 'npm test')]),
  user(sessionId, 2, [result('toolu_1', 'fail')]),
  boundary(sessionId, 3),
  summary(sessionId, 4),
  assistant(sessionId, 5, 'a2', [bash('toolu_2', 'npm test')]),
  user(sessionId, 6, [result('toolu_2', 'pass')]),
  assistant(sessionId, 7, 'a3', [{ type: 'text', text: 'Fixed and verified.' }]),
];

async function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'rt-compact-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  try { return await fn(store); } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}
const turnIds = (store) => store.db.prepare('SELECT id, turn_id FROM agent_exchanges ORDER BY started_at_ms').all();

test('Claude Code calls after a compaction stay in the turn of the prompt they answer', async () => {
  const sid = '11111111-1111-1111-1111-111111111111';
  const rows = exchangesFromTranscript(compactedTurn(sid), { final: true });
  assert.equal(rows.length, 3);
  // The summary stays context, not a prompt: nothing is invented to open a turn.
  assert.equal(rows[1].request.payload.input.some((item) => item.role === 'user'), false);
  assert.equal(rows[0].compacted_from_span_id, undefined);
  assert.equal(rows[1].compacted_from_span_id, rows[0].span_id);
  assert.equal(rows[2].compacted_from_span_id, rows[0].span_id);

  await withStore(async (store) => {
    for (const row of rows) store.recordExchange(row);
    for (const row of rows) store.recordExchange(row); // a re-read transcript records nothing twice
    const ids = turnIds(store);
    assert.equal(ids.length, 3);
    assert.ok(ids[0].turn_id);
    assert.deepEqual(ids.map((row) => row.turn_id), [ids[0].turn_id, ids[0].turn_id, ids[0].turn_id]);
    const traces = await readTraces(store, { includeHistory: true, limit: 0, evidence: true });
    assert.equal(traces.length, 1);
    assert.equal(traces[0].title, 'Fix the failing test');
    assert.deepEqual(traces[0].callVerifications.map((call) => call.call_id), ['toolu_1', 'toolu_2']);
    assert.equal(traces[0].answer, 'Fixed and verified.');
  });
});

test('incremental reads of a compacted transcript file every call under the original turn', async () => {
  const sid = '22222222-2222-2222-2222-222222222222';
  const lines = compactedTurn(sid);
  await withStore(async (store) => {
    // The hook re-reads the growing transcript; the last call is complete only once final.
    for (const end of [3, 6, lines.length]) {
      for (const row of exchangesFromTranscript(lines.slice(0, end), { final: end === lines.length })) store.recordExchange(row);
    }
    const ids = turnIds(store);
    assert.equal(ids.length, 3);
    assert.equal(new Set(ids.map((row) => row.turn_id)).size, 1);
    assert.ok(ids[0].turn_id);
  });
});

test('a prompt after a compaction opens its own turn, and a compaction before any call adds none', async () => {
  const sid = '33333333-3333-3333-3333-333333333333';
  const lines = [
    ...compactedTurn(sid),
    user(sid, 8, 'Now update the changelog'),
    assistant(sid, 9, 'a4', [{ type: 'text', text: 'Updated.' }]),
  ];
  const rows = exchangesFromTranscript(lines, { final: true });
  assert.equal(rows[3].compacted_from_span_id, undefined);

  const early = '44444444-4444-4444-4444-444444444444';
  const earlyRows = exchangesFromTranscript([boundary(early, 0), summary(early, 1), assistant(early, 2, 'b1', [{ type: 'text', text: 'Resumed.' }])], { final: true });
  assert.equal(earlyRows[0].compacted_from_span_id, undefined);

  await withStore(async (store) => {
    for (const row of [...rows, ...earlyRows]) store.recordExchange(row);
    const traces = await readTraces(store, { includeHistory: true, limit: 0, evidence: true });
    assert.deepEqual(traces.map((trace) => trace.title).sort(), ['Fix the failing test', 'Now update the changelog']);
    const byId = new Map(turnIds(store).map((row) => [row.id, row.turn_id]));
    assert.equal(byId.get(earlyRows[0].span_id), null);
  });
});

test('a compaction link never reaches a turn in another session', async () => {
  const a = '55555555-5555-5555-5555-555555555555';
  const rows = exchangesFromTranscript(compactedTurn(a), { final: true });
  await withStore(async (store) => {
    store.recordExchange(rows[0]);
    // The same link filed under another session (e.g. another sandbox) is not followed.
    store.recordExchange({ ...rows[1], session_id: 'rtp-' + 'ab'.repeat(16) });
    const byId = new Map(turnIds(store).map((row) => [row.id, row.turn_id]));
    assert.ok(byId.get(rows[0].span_id));
    assert.equal(byId.get(rows[1].span_id), null);
  });
});
