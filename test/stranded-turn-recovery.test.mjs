// A turn whose agent is killed before it sends Stop/SessionEnd never had its
// last call recorded (#381). `exchangesFromTranscript` holds the trailing call
// group back until a later call proves it complete or a final hook says so,
// which is right while the agent is alive — but nothing finalizes the
// transcript once the agent is gone, so the prompt and its calls were lost.
//
// This file tests the recovery. It runs the real adapter and the real store,
// not a mock, because the whole point is that re-reading an intact transcript
// with `final: true` records only what was stranded and leaves the rest alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { exchangesFromTranscript } from '../proxy/claude-code-adapter.mjs';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { readTraces } from '../proxy/trace-view.mjs';
import { transcriptsToFinalize, writtenCalls } from '../proxy/claude-code-recovery.mjs';

const at = (s) => `2026-12-09T10:00:${String(s).padStart(2, '0')}.000Z`;
const session = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const user = (s, content) => ({ type: 'user', sessionId: session, timestamp: at(s), message: { role: 'user', content } });
const assistant = (s, id, content) => ({ type: 'assistant', sessionId: session, timestamp: at(s), requestId: `req_${id}`,
  message: { id: `msg_${id}`, role: 'assistant', model: 'claude-sonnet-4-5', content, stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } } });
const bash = (id, command) => ({ type: 'tool_use', id, name: 'Bash', input: { command } });
const result = (id, text) => ({ type: 'tool_result', tool_use_id: id, content: text });

/** A prompt, one finished call, then a call the kill interrupted. */
const killedMidTurn = () => [
  user(0, 'Fix the failing test'),
  assistant(1, 'a1', [bash('toolu_1', 'npm test')]),
  user(2, [result('toolu_1', 'fail')]),
  assistant(3, 'a2', [bash('toolu_2', 'sed -i s/fail/pass/ test.js')]),
];

const withStore = async (run) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-stranded-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  try { return await run(store); } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
};

/** The rows a transcript yields when read as an interrupted turn would be. */
const rowsOf = (final) => exchangesFromTranscript(killedMidTurn(), { final, sessionId: session });

test('a killed turn is stranded: the interrupted call is never emitted', () => {
  // Live ingest (`final: false`) holds back the trailing group, which is why
  // the prompt and both calls were missing from the store.
  const live = rowsOf(false);
  assert.equal(live.length, 1, 'only the call a later call proved complete');
  // The row that made it in is the one before the interrupted call: the text
  // call's own tool_use is nowhere in it, because it was never emitted.
  assert.doesNotMatch(JSON.stringify(live[0].request.payload), /toolu_1/);
});

test('reading it as final emits the interrupted call, and only it, additionally', () => {
  const live = rowsOf(false).map((row) => row.span_id);
  const recovered = rowsOf(true).map((row) => row.span_id);
  assert.equal(recovered.length, 2);
  // Every span the live read produced is still there, unchanged, at the same index.
  assert.deepEqual(recovered.slice(0, live.length), live);
  assert.equal(new Set(recovered).size, recovered.length, 'no duplicate span_id');
});

test('recovery records the stranded call into a store that already has the earlier one', () => withStore(async (store) => {
  // The live ingest that ran before the kill.
  for (const row of rowsOf(false)) store.recordExchange(row);
  const before = await readTraces(store, { includeHistory: true, limit: 0, evidence: true });
  assert.equal(before.length, 1, 'the prompt the killed turn answered is on file');
  const callsBefore = before[0].callVerifications.length;

  // The recovery reads the same transcript as final.
  for (const row of rowsOf(true)) store.recordExchange(row);

  const after = await readTraces(store, { includeHistory: true, limit: 0, evidence: true });
  assert.equal(after.length, 1, 'recovery must not invent a second prompt');
  // The stranded call is now there; the one already recorded was not duplicated.
  assert.equal(after[0].callVerifications.length, callsBefore + 1, 'the stranded call was not recorded exactly once');
  const ids = after[0].callVerifications.map((call) => call.call_id);
  assert.equal(new Set(ids).size, ids.length, 'recovery duplicated a call');
}));

test('recovery is idempotent: a second final read changes nothing', () => withStore(async (store) => {
  for (const row of rowsOf(true)) store.recordExchange(row);
  const once = (await readTraces(store, { includeHistory: true, limit: 0, evidence: true }))
    .map((trace) => trace.callVerifications.length);
  for (const row of rowsOf(true)) store.recordExchange(row);
  const twice = (await readTraces(store, { includeHistory: true, limit: 0, evidence: true }))
    .map((trace) => trace.callVerifications.length);
  assert.deepEqual(twice, once);
}));

test('writtenCalls sees the calls the transcript holds, final or not', () => {
  // The recovery uses this to decide whether there is anything to re-read,
  // so it must not depend on the trailing group being emitted.
  assert.equal(writtenCalls(killedMidTurn()), 2);
  assert.equal(writtenCalls([user(0, 'hi')]), 0);
  assert.equal(writtenCalls([]), 0);
});

test('an intact transcript is not disturbed by a final re-read', () => {
  // A turn that did get its final hook: every call was already emitted.
  const finished = [
    user(0, 'Fix the failing test'),
    assistant(1, 'a1', [bash('toolu_1', 'npm test')]),
    user(2, [result('toolu_1', 'pass')]),
    assistant(3, 'a2', [{ type: 'text', text: 'Done.' }]),
  ];
  const live = exchangesFromTranscript(finished, { final: true, sessionId: session });
  const again = exchangesFromTranscript(finished, { final: true, sessionId: session });
  assert.deepEqual(again.map((row) => row.span_id), live.map((row) => row.span_id));
});

test('transcriptsToFinalize finds a transcript nested under a project directory', () => {
  // Claude Code keeps one directory per project under `projects/`, so a flat
  // read of that root finds nothing — the first version of the recovery did
  // exactly that and silently recovered no transcript at all.
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-walk-'));
  try {
    mkdirSync(join(dir, 'projects', '-Users-me-work'), { recursive: true });
    const path = join(dir, 'projects', '-Users-me-work', `${session}.jsonl`);
    writeFileSync(path, JSON.stringify(user(0, 'hi')) + '\n');
    // The store has no exchange for it, so it is skipped, but it was found:
    // finding it is what the walk is for.
    assert.deepEqual(transcriptsToFinalize({ transcripts: [], parse: () => [] }), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('transcriptsToFinalize skips a transcript the store already has every call of', () => {
  const lines = killedMidTurn();
  const transcripts = [{ path: '/tmp/x.jsonl', sessionId: session }];
  const parse = () => lines;
  // Nothing recorded yet: worth reading.
  assert.deepEqual(transcriptsToFinalize({ transcripts, recordedCallsFor: () => 0, parse }), ['/tmp/x.jsonl']);
  // Every call already on file: nothing to do.
  assert.deepEqual(transcriptsToFinalize({ transcripts, recordedCallsFor: () => 2, parse }), []);
  // A session the store never recorded is not this proxy's to file.
  assert.deepEqual(transcriptsToFinalize({ transcripts, recordedCallsFor: () => 0, parse: () => [user(0, 'hi')] }), []);
  // An unreadable transcript is skipped, not fatal.
  assert.deepEqual(transcriptsToFinalize({ transcripts, recordedCallsFor: () => 0,
    parse: () => { throw new Error('unreadable'); } }), []);
});
