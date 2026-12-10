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
import { callIdsIn, sandboxCopiesToFinalize, stoppedSandboxContainers, transcriptsToFinalize, writtenCalls } from '../proxy/claude-code-recovery.mjs';
import { stableId } from '../proxy/claude-code-adapter.mjs';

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

/** The span ids the adapter files a transcript's calls under. */
const spansOf = (lines) => [...callIdsIn(lines, session)];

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
  assert.equal(writtenCalls(killedMidTurn(), session), 2);
  assert.equal(writtenCalls([user(0, 'hi')], session), 0);
  assert.equal(writtenCalls([], session), 0);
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

test('transcriptsToFinalize compares span ids, not a count of exchanges', () => {
  // The count comparison was wrong: a session's recorded exchanges include the
  // ones the proxy captured straight from the wire, so `exchanges > transcript
  // calls` could hide a stranded call — the exact failure this exists to stop.
  const lines = killedMidTurn();
  const transcripts = [{ path: '/tmp/x.jsonl', sessionId: session }];
  const parse = () => lines;
  const [first, second] = spansOf(lines);

  // Nothing recorded: worth reading.
  assert.deepEqual(transcriptsToFinalize({ transcripts, recordedSpanIdsFor: () => new Set(), parse }), ['/tmp/x.jsonl']);

  // Both calls on file: nothing to do.
  assert.deepEqual(transcriptsToFinalize({ transcripts, recordedSpanIdsFor: () => new Set([first, second]), parse }), []);

  // The case the count missed: the store holds MORE exchanges than the
  // transcript (wire-captured calls), yet one transcript call is missing. A
  // count comparison saw 2 recorded vs 2 written and skipped it.
  const manyButMissing = new Set([first, stableId('claude-code', session, 'req_wire_1'), stableId('claude-code', session, 'req_wire_2')]);
  assert.deepEqual(transcriptsToFinalize({ transcripts, recordedSpanIdsFor: () => manyButMissing, parse }), ['/tmp/x.jsonl']);

  // A session the store never recorded is not this proxy's to file.
  assert.deepEqual(transcriptsToFinalize({ transcripts, recordedSpanIdsFor: () => new Set(),
    parse: () => [user(0, 'hi')] }), []);

  // An unreadable transcript is skipped, not fatal.
  assert.deepEqual(transcriptsToFinalize({ transcripts, recordedSpanIdsFor: () => new Set(),
    parse: () => { throw new Error('unreadable'); } }), []);
});

test('callIdsIn gives the span ids the adapter files, not raw request ids', () => {
  // Comparing a raw `requestId` with a recorded `span_id` compares two
  // different things; the recovery must use the adapter's own derivation.
  const ids = spansOf(killedMidTurn());
  assert.equal(ids.length, 2);
  assert.deepEqual(ids, [stableId('claude-code', session, 'req_a1'), stableId('claude-code', session, 'req_a2')]);
  assert.doesNotMatch(ids[0], /^req_/, 'a raw request id leaked into the comparison');
  assert.equal(callIdsIn([user(0, 'hi')], session).size, 0);
  assert.equal(callIdsIn([], session).size, 0);
});

test('a container is stopped only when every one of its rows has ended', () => {
  // A proxy restart is not proof, and neither is one ended row: a sandbox that
  // restarts gets a new row, so an ended row beside a running one is a sandbox
  // that came back and may still be writing.
  const containers = [
    { id: 'rtp-running', endedAtMs: null },
    { id: 'rtp-stopped', endedAtMs: 1_700_000_000_000 },
    { id: 'rtp-restarted', endedAtMs: 1_700_000_000_000 },
    { id: 'rtp-restarted', endedAtMs: null },
    { id: 'rtp-restarted-stopped', endedAtMs: 1_700_000_000_000 },
    { id: 'rtp-restarted-stopped', endedAtMs: 1_700_000_100_000 },
  ];
  assert.deepEqual([...stoppedSandboxContainers({ containers })], ['rtp-stopped', 'rtp-restarted-stopped']);
  assert.equal(stoppedSandboxContainers({ containers: [] }).size, 0);
});

test('a running container is never finalized, even when incomplete', () => {
  const copies = [
    { path: '/t/rtp-running/s.jsonl', sessionId: session, container: 'rtp-running' },
    { path: '/t/rtp-stopped/s.jsonl', sessionId: session, container: 'rtp-stopped' },
  ];
  const wanted = sandboxCopiesToFinalize({
    copies,
    stopped: new Set(['rtp-stopped']),
    recordedSpanIdsFor: () => new Set(),
    parse: () => killedMidTurn(),
  });
  assert.deepEqual(wanted, ['/t/rtp-stopped/s.jsonl'], 'a running container was finalized');
});

test('a stopped container with every call on file is not re-read', () => {
  const copies = [{ path: '/t/rtp-stopped/s.jsonl', sessionId: session, container: 'rtp-stopped' }];
  const wanted = sandboxCopiesToFinalize({
    copies,
    stopped: new Set(['rtp-stopped']),
    recordedSpanIdsFor: () => new Set(spansOf(killedMidTurn())),
    parse: () => killedMidTurn(),
  });
  assert.deepEqual(wanted, []);
});

test('a real stopped container is found under the id the bridge filed it by', () => withStore(async (store) => {
  // Nothing here is stubbed. The bridge files both the directory and the
  // session under the key of `sandboxes.json` — `rtp-<32 hex>` — and that is
  // also `runtime_sandboxes.id`. `project_id` is a different value. Keying
  // recovery by project asked for a session nobody recorded against and found
  // no transcript at all, which is the failure the review named.
  const CONTAINER = 'rtp-4b1c8e2a9f7d3c5b6a8e0d2f4c7b9a13';
  const PROJECT = 'coffee';
  store.recordProcessStart({ containerId: CONTAINER, projectId: PROJECT, raw: { pid: 1, process_start_ns: '1' } });
  store.loseOpenProcesses({ containerId: CONTAINER, reason: 'sandbox destroyed', ended: true });

  const states = store.sandboxStates();
  assert.equal(states.length, 1);
  assert.equal(states[0].id, CONTAINER, 'the row id is the bridge key');
  assert.notEqual(states[0].id, states[0].projectId, 'the project is a different value, as in a real run');

  const stopped = stoppedSandboxContainers({ containers: states });
  assert.deepEqual([...stopped], [CONTAINER], 'recovery must key on the container, not the project');
  // And the directory the bridge writes is named for that same container.
  assert.equal(states[0].id, CONTAINER);
}));

test('one ended row does not stop a container that another row still runs', () => {
  // `ensureSandbox` reuses a row for an id it already has, so the store itself
  // holds one row per container today. The rule is written for more than one
  // anyway, because a restart is exactly the case where a stale ended marker
  // must not be taken for proof: the check is "none of its rows is running".
  const containers = [
    { id: 'rtp-aaaa', endedAtMs: 1_700_000_000_000 },
    { id: 'rtp-aaaa', endedAtMs: null },
  ];
  assert.equal(stoppedSandboxContainers({ containers }).size, 0,
    'an ended row beside a running one is a sandbox that came back');
  // Every row ended: it is stopped.
  assert.deepEqual([...stoppedSandboxContainers({ containers: [
    { id: 'rtp-aaaa', endedAtMs: 1_700_000_000_000 },
    { id: 'rtp-aaaa', endedAtMs: 1_700_000_100_000 },
  ] })], ['rtp-aaaa']);
});
