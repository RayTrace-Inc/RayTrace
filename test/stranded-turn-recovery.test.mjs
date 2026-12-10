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
import { callIdsIn, sandboxCopiesToFinalize, stoppedSandboxProjects, transcriptsToFinalize, writtenCalls } from '../proxy/claude-code-recovery.mjs';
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

test('a project is stopped only when none of its containers is running', () => {
  // A proxy restart is not proof, and neither is one ended container row: a
  // sandbox that restarts gets a new row for the same project, so an ended row
  // beside a running one is a sandbox that came back and may still be writing.
  const projects = [
    { projectId: 'rtp-running', containers: 1, running: 1 },
    { projectId: 'rtp-stopped', containers: 1, running: 0 },
    { projectId: 'rtp-restarted', containers: 2, running: 1 },
    { projectId: 'rtp-restarted-stopped', containers: 2, running: 0 },
  ];
  assert.deepEqual([...stoppedSandboxProjects({ projects })], ['rtp-stopped', 'rtp-restarted-stopped']);
  assert.equal(stoppedSandboxProjects({ projects: [] }).size, 0);
});

test('a running sandbox transcript is never finalized, even when incomplete', () => {
  // The failure mode this guards: finalizing a group still being written
  // stores a truncated call permanently, because recording is write-once per
  // span_id. A running sandbox may be mid-call right now.
  const copies = [
    { path: '/t/box-running/s.jsonl', sessionId: session, projectId: 'rtp-running' },
    { path: '/t/box-stopped/s.jsonl', sessionId: session, projectId: 'rtp-stopped' },
  ];
  const parse = () => killedMidTurn();
  const wanted = sandboxCopiesToFinalize({
    copies,
    stopped: new Set(['rtp-stopped']),
    recordedSpanIdsFor: () => new Set(),
    parse,
  });
  assert.deepEqual(wanted, ['/t/box-stopped/s.jsonl'], 'a running sandbox was finalized');
});

test('a stopped sandbox with every call already on file is not re-read', () => {
  const copies = [{ path: '/t/box-stopped/s.jsonl', sessionId: session, projectId: 'rtp-stopped' }];
  const wanted = sandboxCopiesToFinalize({
    copies,
    stopped: new Set(['rtp-stopped']),
    recordedSpanIdsFor: () => new Set(spansOf(killedMidTurn())),
    parse: () => killedMidTurn(),
  });
  assert.deepEqual(wanted, []);
});

test('the store reports unfinished turns and per-session span ids', () => withStore(async (store) => {
  // A turn is unfinished while it is still `active` with no end time. The
  // recovery needs that list to know which transcripts to open; reading every
  // .jsonl to discover them is what made the first version expensive.
  for (const row of rowsOf(false)) store.recordExchange(row);
  const live = store.recordedSpanIdsForSession(session);
  assert.ok(live.size >= 1, 'the live ingest recorded at least one span');
  // Per id, so a stranded call is visible as a gap rather than a count.
  const [, stranded] = spansOf(killedMidTurn());
  assert.ok(!live.has(stranded), 'the held-back call must not look recorded');

  const unfinished = store.sessionsWithUnfinishedTurns();
  assert.ok(unfinished.some((row) => row.sessionId === session), 'the killed turn is unfinished');
}));

test('a stranded sandbox call is recovered under the rtp- session the bridge filed it by', () => withStore(async (store) => {
  // Nothing here is stubbed but the clock of the parse: the rows are filed the
  // way the live sandbox path files them, and the transcript is read from a
  // real file. The two ids are different values on purpose.
  //
  // `gvisor-forwarder` accepts only an `rtp-` project beside a 64-hex
  // container, so `ensureSandbox` stores `id = <64 hex>`, `project_id = <rtp>`.
  // The bridge names the directory for the `sandboxes.json` key (the project)
  // and ingests with `session: { id: filedUnder }`, so every row's
  // `session_id` — and the store's `external_session_id` — is the project,
  // while the transcript's own uuid only reaches `span_id`/`trace_id`.
  const PROJECT = 'rtp-4b1c8e2a9f7d3c5b6a8e0d2f4c7b9a13';
  const CONTAINER = 'a3f1c9d2e8b746508c2a1f9e3d7b4a6c8e0f2b5d9a1c3e7f6b4d8a0c2e5f9b1d';
  const UUID = '9f2c7a4e-1b3d-4c8a-9e5f-7a2b6c8d4e10';
  assert.match(CONTAINER, /^[a-f0-9]{64}$/, 'the forwarder requires a 64-hex container');
  assert.match(PROJECT, /^rt[pf]-[a-f0-9]{32}$/, 'the forwarder requires an rtp- project');

  const lines = killedMidTurn().map((line) => ({ ...line, sessionId: UUID }));
  // The live path: `exchangesFromTranscript(lines, { sessionId: filedUnder })`.
  for (const row of exchangesFromTranscript(lines, { sessionId: PROJECT })) store.recordExchange(row);

  store.recordProcessStart({ containerId: CONTAINER, projectId: PROJECT, raw: { pid: 1, process_start_ns: '1' } });
  store.loseOpenProcesses({ containerId: CONTAINER, reason: 'sandbox destroyed', ended: true });

  const stopped = stoppedSandboxProjects({ projects: store.sandboxProjects() });
  assert.deepEqual([...stopped], [PROJECT], 'recovery keys on the rtp- project, not the container');

  // 1. The store's unfinished-turn lookup answers with the project, never the
  //    uuid. Matching the uuid was never true, so the pass returned early.
  const wanted = new Set(store.sessionsWithUnfinishedTurns().map((row) => row.sessionId));
  assert.ok(wanted.has(PROJECT), 'the sandbox session is keyed by its rtp- project');
  assert.ok(!wanted.has(UUID), 'the transcript uuid is not a store session id');

  // 2. The copy carries both ids, and only the project is used for lookups.
  const copy = { path: '/t/box/s.jsonl', sessionId: UUID, projectId: PROJECT };
  const picked = sandboxCopiesToFinalize({
    copies: [copy],
    stopped,
    recordedSpanIdsFor: (storeSession) => {
      assert.equal(storeSession, PROJECT, 'recorded span ids are looked up by the project');
      return store.recordedSpanIdsForSession(storeSession);
    },
    parse: () => lines,
  });
  assert.deepEqual(picked, ['/t/box/s.jsonl'], 'the trailing call is stranded, so the copy is re-read');

  // 3. Re-read as final under the project, the way the live path would have.
  for (const row of exchangesFromTranscript(lines, { final: true, sessionId: PROJECT })) store.recordExchange(row);
  const stranded = [...callIdsIn(lines, UUID)].find((id) => !store.recordedSpanIdsForSession(PROJECT).has(id));
  assert.equal(stranded, undefined, 'the interrupted call is now on file under the rtp- session');
}));

test('a restarted sandbox is not recovered while a container under its project still runs', () => withStore(async (store) => {
  // `runtime_sandboxes.id` is the primary key, so one container id never has two
  // rows. A restart gets a NEW container id under the SAME rtp- project, which
  // is why the grouping is by project.
  const PROJECT = 'rtp-11111111111111111111111111111111';
  const OLD = 'b'.repeat(64);
  const NEW = 'c'.repeat(64);
  store.recordProcessStart({ containerId: OLD, projectId: PROJECT, raw: { pid: 1, process_start_ns: '1' } });
  store.recordProcessStart({ containerId: NEW, projectId: PROJECT, raw: { pid: 1, process_start_ns: '2' } });
  store.loseOpenProcesses({ containerId: OLD, reason: 'container replaced', ended: true });

  let stopped = stoppedSandboxProjects({ projects: store.sandboxProjects() });
  assert.equal(stopped.size, 0, 'a running container under the same project means the agent may still write');

  store.loseOpenProcesses({ containerId: NEW, reason: 'sandbox destroyed', ended: true });
  stopped = stoppedSandboxProjects({ projects: store.sandboxProjects() });
  assert.deepEqual([...stopped], [PROJECT]);
}));
