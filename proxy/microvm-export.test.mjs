import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openEvidenceStore } from './evidence-store.mjs';
import { exportSandboxEvidence } from './microvm-export.mjs';
import { recordHookEvents } from './hook-events.mjs';

const CONTAINER = 'a'.repeat(64);
const PROJECT = 'rtp-' + '1'.repeat(32);

function makeJsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return body; },
  };
}

function makeViewerFetch({
  totalFacts = 0,
  failFactsAtAfter = null,
  eventPages = [],
  stallBehindLatest = false,
  delayFinalEventPolls = 0,
} = {}) {
  const facts = Array.from({ length: totalFacts }, (_, idx) => ({
    id: idx + 1,
    fact_id: `dns-${idx + 1}`,
    kind: 'dns',
    call_id: `call_${(idx % 5) + 1}`,
    name: `host-${idx + 1}.example.test`,
    effect: 'resolved',
    addresses: ['192.0.2.1'],
    first_ns: String(1_700_000_000_000_000_000n + BigInt(idx) * 1_000_000n),
    last_ns: String(1_700_000_000_000_000_000n + BigInt(idx) * 1_000_000n),
  }));

  const flatEvents = eventPages.flat();
  const maxEventId = flatEvents.length ? flatEvents[flatEvents.length - 1].event_id : 0;
  let eventPollCount = 0;
  let delayedPollsRemaining = delayFinalEventPolls;

  return async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/time') {
      return makeJsonResponse({ now_ms: Date.now() });
    }
    if (parsed.pathname === '/facts') {
      const after = Number(parsed.searchParams.get('after') || 0);
      const limit = Number(parsed.searchParams.get('limit') || 1000);
      if (failFactsAtAfter !== null && after >= failFactsAtAfter) {
        return makeJsonResponse({ error: 'injected_facts_failure' }, 500);
      }
      const slice = facts.filter((f) => f.id > after).slice(0, limit);
      const lastId = slice.length ? slice[slice.length - 1].id : after;
      const more = lastId < totalFacts;
      return makeJsonResponse({
        facts: slice,
        next_after: more ? lastId : null,
        latest: totalFacts,
      });
    }
    if (parsed.pathname === '/events') {
      eventPollCount += 1;
      const after = Number(parsed.searchParams.get('after') || 0);
      const now = Date.now();
      const baseStream = { id: 'conn-1', collector_id: 'boot-1', started_ms: now - 5000, heartbeat_ms: now, ended_ms: null, clock_measured: true };

      if (stallBehindLatest) {
        if (after === 0 && flatEvents.length) {
          const first = flatEvents[0];
          return makeJsonResponse({
            events: [first],
            next_after: first.event_id,
            coverage: {
              source_instance_id: 'boot-1',
              source_connection_id: 'conn-1',
              checked_at_ms: now,
              heartbeat_ms: now,
              latest: Math.max(maxEventId, 50),
              streams: [baseStream],
            },
          });
        }
        return makeJsonResponse({
          events: [],
          next_after: Math.max(after, 1),
          coverage: {
            source_instance_id: 'boot-1',
            source_connection_id: 'conn-1',
            checked_at_ms: now,
            heartbeat_ms: now,
            latest: Math.max(maxEventId, 50),
            streams: [baseStream],
          },
        });
      }

      // Hold the final event page behind latest for `delayFinalEventPolls` empty polls
      const pageIdx = eventPages.findIndex((pg) => pg.length && pg[0].event_id > after);
      if (pageIdx === eventPages.length - 1 && delayedPollsRemaining > 0) {
        delayedPollsRemaining -= 1;
        return makeJsonResponse({
          events: [],
          next_after: after,
          coverage: {
            source_instance_id: 'boot-1',
            source_connection_id: 'conn-1',
            checked_at_ms: now,
            heartbeat_ms: now,
            latest: maxEventId,
            streams: [baseStream],
          },
        });
      }

      const slice = pageIdx >= 0 ? eventPages[pageIdx] : [];
      const nextAfter = pageIdx >= 0 && pageIdx < eventPages.length - 1
        ? slice[slice.length - 1].event_id
        : null;
      return makeJsonResponse({
        events: slice,
        next_after: nextAfter,
        coverage: {
          source_instance_id: 'boot-1',
          source_connection_id: 'conn-1',
          checked_at_ms: now,
          heartbeat_ms: now,
          latest: maxEventId,
          streams: [baseStream],
        },
      });
    }
    return makeJsonResponse({}, 404);
  };
}

test('exportSandboxEvidence paginates exact fact identities at 999, 1000, 1001, 5000, and 10000 facts', async () => {
  for (const total of [999, 1000, 1001, 5000, 10000]) {
    const dir = mkdtempSync(join(tmpdir(), `rt-f3-${total}-`));
    const db = openEvidenceStore(join(dir, 'evidence.db'));
    try {
      const status = await exportSandboxEvidence({
        db,
        viewerBase: 'http://viewer.local',
        fetchImpl: makeViewerFetch({ totalFacts: total }),
        containerId: CONTAINER,
        projectId: PROJECT,
        sessionName: 'test-sb',
      });
      assert.equal(status.complete, true, `expected complete export for ${total} facts`);
      assert.equal(status.facts.complete, true);
      assert.equal(status.facts.written, total);
      assert.equal(status.facts.cursor, total);
      assert.deepEqual(status.incomplete_reasons, []);

      const rows = db.db.prepare(
        "SELECT stream_sequence, json_extract(payload_json, '$.fact_id') AS fid FROM runtime_events WHERE event_kind = 'activity_fact' ORDER BY stream_sequence",
      ).all();
      assert.equal(rows.length, total);
      assert.equal(rows[0].stream_sequence, 1);
      assert.equal(rows[0].fid, 'dns-1');
      assert.equal(rows[rows.length - 1].stream_sequence, total);
      assert.equal(rows[rows.length - 1].fid, `dns-${total}`);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('interrupted /facts pagination discloses incomplete collection in export status and captureHealth', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-f3-fail-'));
  const db = openEvidenceStore(join(dir, 'evidence.db'));
  const startMs = Date.now() - 1000;
  try {
    const status = await exportSandboxEvidence({
      db,
      viewerBase: 'http://viewer.local',
      fetchImpl: makeViewerFetch({ totalFacts: 2500, failFactsAtAfter: 2000 }),
      containerId: CONTAINER,
      projectId: PROJECT,
    });
    assert.equal(status.complete, false);
    assert.equal(status.facts.complete, false);
    assert.equal(status.facts.reason, 'facts_fetch_failed');
    assert.ok(status.incomplete_reasons.includes('facts_fetch_failed'));
    assert.equal(status.facts.written, 2000);

    const health = db.captureHealth(PROJECT, { since: startMs, until: Date.now() + 1000, now: Date.now() });
    assert.equal(health.history, 'gaps_detected');
    assert.ok(health.issues.some((i) => i.reason === 'collection_error'));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('exportSandboxEvidence drains 12+ event pages across delayed final events and discloses stalled cursors behind latest', async () => {
  // 12 pages of 100 events each (1200 total), with final page delayed 4 polls
  const pages = [];
  let eid = 1;
  const baseNs = 1_700_000_000_000_000_000n;
  for (let p = 0; p < 12; p += 1) {
    const page = [];
    for (let j = 0; j < 100; j += 1) {
      const pid = 1000 + eid;
      page.push({
        event_id: eid,
        source_instance_id: 'boot-1',
        source_connection_id: 'conn-1',
        container_id: CONTAINER,
        kind: 'exec_succeeded',
        pid,
        ppid: 1,
        process_start_ns: String(baseNs + BigInt(eid) * 1000n),
        timestamp_ns: String(baseNs + BigInt(eid) * 1_000_000n),
        executable: '/bin/echo',
        argv: ['/bin/echo', `item-${eid}`],
      });
      eid += 1;
    }
    pages.push(page);
  }

  const dir1 = mkdtempSync(join(tmpdir(), 'rt-f3-delay-'));
  const db1 = openEvidenceStore(join(dir1, 'evidence.db'));
  try {
    const status = await exportSandboxEvidence({
      db: db1,
      viewerBase: 'http://viewer.local',
      fetchImpl: makeViewerFetch({ totalFacts: 10, eventPages: pages, delayFinalEventPolls: 4 }),
      containerId: CONTAINER,
      projectId: PROJECT,
      maxStagnantPolls: 3,
      maxBehindStagnantPolls: 8,
    });
    assert.equal(status.complete, true, 'delayed final event page must be captured instead of stopping after 3 stagnant polls');
    assert.equal(status.events.complete, true);
    assert.equal(status.events.cursor, 1200);
    assert.equal(status.events.latest, 1200);
  } finally {
    db1.close();
    rmSync(dir1, { recursive: true, force: true });
  }

  // Permanently stalled behind latest must explicitly disclose incomplete collection
  const dir2 = mkdtempSync(join(tmpdir(), 'rt-f3-stall-'));
  const db2 = openEvidenceStore(join(dir2, 'evidence.db'));
  const startMs = Date.now() - 1000;
  try {
    const status = await exportSandboxEvidence({
      db: db2,
      viewerBase: 'http://viewer.local',
      fetchImpl: makeViewerFetch({ totalFacts: 0, eventPages: [[pages[0][0]]], stallBehindLatest: true }),
      containerId: CONTAINER,
      projectId: PROJECT,
      maxBehindStagnantPolls: 4,
    });
    assert.equal(status.complete, false);
    assert.equal(status.events.complete, false);
    assert.equal(status.events.reason, 'events_cursor_behind_latest');
    assert.ok(status.incomplete_reasons.includes('events_cursor_behind_latest'));
    const health = db2.captureHealth(PROJECT, { since: startMs, until: Date.now() + 1000, now: Date.now() });
    assert.equal(health.history, 'gaps_detected');
  } finally {
    db2.close();
    rmSync(dir2, { recursive: true, force: true });
  }
});

test('hook_state_reset events persist into evidence.db and surface in captureHealth', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-f4-reset-'));
  const db = openEvidenceStore(join(dir, 'evidence.db'));
  const now = Date.now();
  const agentUuid = '11111111-1111-4111-8111-111111111111';
  try {
    // Seed an otherwise healthy capture stream
    db.saveCaptureProgress({
      containerId: CONTAINER,
      projectId: PROJECT,
      sourceId: 'boot-1',
      cursor: 10,
      coverage: {
        source_instance_id: 'boot-1',
        checked_at_ms: now,
        latest: 10,
        forwarded_through_ms: now,
        streams: [{ id: 'conn-1', collector_id: 'boot-1', started_ms: now - 5000, heartbeat_ms: now, ended_ms: null, clock_measured: true }],
      },
    });
    assert.equal(db.captureHealth(PROJECT, { since: now - 4000, until: now, now }).history, 'no_known_gaps');

    // Deliver hook_state_reset twice (simulating retry) -> recorded once, surfaced in captureHealth
    const resetEvent = {
      id: `hook-state-reset-${agentUuid}-4096`,
      kind: 'hook_state_reset',
      reason: 'state_dir_missing_on_409',
      server_offset: 4096,
      recorded_at_ms: now - 1000,
    };
    assert.equal(recordHookEvents(db, { sandboxId: PROJECT, containerId: CONTAINER, agentSessionId: agentUuid, events: [resetEvent] }), 1);
    assert.equal(recordHookEvents(db, { sandboxId: PROJECT, containerId: CONTAINER, agentSessionId: agentUuid, events: [resetEvent] }), 1);

    const rows = db.db.prepare("SELECT event_kind, payload_json FROM runtime_events WHERE event_kind = 'hook_state_reset'").all();
    assert.equal(rows.length, 1);
    const payload = JSON.parse(rows[0].payload_json);
    assert.equal(payload.reason, 'state_dir_missing_on_409');
    assert.equal(payload.server_offset, 4096);

    const health = db.captureHealth(PROJECT, { since: now - 4000, until: now, now });
    assert.equal(health.history, 'gaps_detected');
    const issue = health.issues.find((i) => i.reason === 'hook_state_reset');
    assert.ok(issue, 'captureHealth must report hook_state_reset issue');
    assert.equal(issue.detail, 'state_dir_missing_on_409');
    assert.equal(issue.serverOffset, 4096);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('exportSandboxEvidence discloses bridge_unavailable when sandbox bridge died during run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-bridge-dead-'));
  const db = openEvidenceStore(join(dir, 'evidence.db'));
  const startMs = Date.now() - 1000;
  try {
    const viewerFetch = makeViewerFetch({ totalFacts: 2, eventPages: [[]] });
    const status = await exportSandboxEvidence({
      db,
      viewerBase: 'http://viewer.local',
      bridgeBase: 'http://bridge.local',
      fetchImpl: async (url, init) => {
        if (String(url).startsWith('http://bridge.local')) {
          throw new Error('connect ECONNREFUSED 127.0.0.1:8799');
        }
        return viewerFetch(url, init);
      },
      containerId: CONTAINER,
      projectId: PROJECT,
    });
    assert.equal(status.complete, false, 'export must not report complete=true when proxy bridge is dead');
    assert.ok(status.incomplete_reasons.includes('bridge_unavailable'));
    assert.equal(status.bridge?.healthy, false);
    const health = db.captureHealth(PROJECT, { since: startMs, until: Date.now() + 1000, now: Date.now() });
    assert.equal(health.history, 'gaps_detected');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('exportSandboxEvidence finalizes stranded sandbox transcripts on disk under compound session id without duplicates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-stranded-export-'));
  const db = openEvidenceStore(join(dir, 'evidence.db'));
  const transcriptsDir = join(dir, 'claude-code');
  const agentUuid = '22222222-2222-4222-8222-222222222222';
  const sessionDir = join(transcriptsDir, PROJECT);
  mkdirSync(sessionDir, { recursive: true });

  const lines = [
    { type: 'user', sessionId: agentUuid, timestamp: '2026-12-16T15:18:00.000Z', message: { role: 'user', content: 'Update summary' } },
    { type: 'assistant', sessionId: agentUuid, timestamp: '2026-12-16T15:18:01.000Z', requestId: 'req_1',
      message: { id: 'msg_1', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'toolu_read_1', name: 'Read', input: { file_path: '/workspace/summary_shared.md' } }],
        usage: { input_tokens: 10, output_tokens: 5 } } },
    { type: 'user', sessionId: agentUuid, timestamp: '2026-12-16T15:18:02.000Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_read_1', content: 'ok' }] } },
    { type: 'assistant', sessionId: agentUuid, timestamp: '2026-12-16T15:18:03.000Z', requestId: 'req_2',
      message: { id: 'msg_2', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'toolu_edit_2', name: 'Edit', input: { file_path: '/workspace/summary_shared.md' } }],
        usage: { input_tokens: 12, output_tokens: 6 } } },
    { type: 'user', sessionId: agentUuid, timestamp: '2026-12-16T15:18:04.000Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_edit_2', content: 'edited' }] } },
  ];
  writeFileSync(join(sessionDir, `${agentUuid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

  try {
    const status = await exportSandboxEvidence({
      db,
      viewerBase: 'http://viewer.local',
      fetchImpl: makeViewerFetch({ totalFacts: 1, eventPages: [[]] }),
      containerId: CONTAINER,
      projectId: PROJECT,
      transcriptsDir,
    });
    assert.equal(status.complete, true);
    assert.equal(status.transcripts?.finalized, 1);

    const calls = db.db.prepare(`
      SELECT t.external_call_id, t.tool_name, s.external_session_id, t.reported_result_sha IS NOT NULL AS has_result
      FROM agent_tool_calls t
      JOIN agent_exchanges e ON e.id = t.exchange_id
      JOIN agent_sessions s ON s.id = e.session_id
      ORDER BY t.proposed_at_ms
    `).all();
    assert.deepEqual(
      calls.map((c) => [c.external_call_id, c.tool_name, c.external_session_id, c.has_result]),
      [
        ['toolu_read_1', 'Read', `${PROJECT}:${agentUuid}`, 1],
        ['toolu_edit_2', 'Edit', `${PROJECT}:${agentUuid}`, 1],
      ],
    );

    // Running export a second time must remain idempotent (no duplicate tool rows)
    const again = await exportSandboxEvidence({
      db,
      viewerBase: 'http://viewer.local',
      fetchImpl: makeViewerFetch({ totalFacts: 1, eventPages: [[]] }),
      containerId: CONTAINER,
      projectId: PROJECT,
      transcriptsDir,
    });
    assert.equal(again.complete, true);
    const countAfter = db.db.prepare('SELECT count(*) AS n FROM agent_tool_calls').get().n;
    assert.equal(countAfter, 2);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('split export preserves growing assistant exchange under the same requestId and converges with one-shot control', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-split-grow-'));
  const dbSplit = openEvidenceStore(join(dir, 'split.db'));
  const dbOneShot = openEvidenceStore(join(dir, 'oneshot.db'));
  const agentUuid = '33333333-3333-4333-8333-333333333333';
  const splitTxDir = join(dir, 'split-tx');
  const oneShotTxDir = join(dir, 'oneshot-tx');
  mkdirSync(join(splitTxDir, PROJECT), { recursive: true });
  mkdirSync(join(oneShotTxDir, PROJECT), { recursive: true });

  const allLines = [
    { type: 'user', sessionId: agentUuid, timestamp: '2026-12-17T10:00:00.000Z', message: { role: 'user', content: 'Read and edit file' } },
    { type: 'assistant', sessionId: agentUuid, timestamp: '2026-12-17T10:00:01.000Z', requestId: 'req_grow',
      message: { id: 'msg_grow', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'toolu_grow_read', name: 'Read', input: { file_path: '/workspace/a.py' } }],
        usage: { input_tokens: 10, output_tokens: 5 } } },
    { type: 'user', sessionId: agentUuid, timestamp: '2026-12-17T10:00:02.000Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_grow_read', content: 'file body' }] } },
    { type: 'assistant', sessionId: agentUuid, timestamp: '2026-12-17T10:00:03.000Z', requestId: 'req_grow',
      message: { id: 'msg_grow', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'toolu_grow_edit', name: 'Edit', input: { file_path: '/workspace/a.py' } }],
        usage: { input_tokens: 10, output_tokens: 12 } } },
    { type: 'user', sessionId: agentUuid, timestamp: '2026-12-17T10:00:04.000Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_grow_edit', content: 'updated' }] } },
    { type: 'assistant', sessionId: agentUuid, timestamp: '2026-12-17T10:00:05.000Z', requestId: 'req_done',
      message: { id: 'msg_done', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Done.' }],
        usage: { input_tokens: 20, output_tokens: 4 } } },
  ];

  const splitFile = join(splitTxDir, PROJECT, `${agentUuid}.jsonl`);
  const oneShotFile = join(oneShotTxDir, PROJECT, `${agentUuid}.jsonl`);
  writeFileSync(oneShotFile, allLines.map((l) => JSON.stringify(l)).join('\n') + '\n');

  try {
    // Stage 1: export early with only user prompt + first Read block (no result yet)
    writeFileSync(splitFile, allLines.slice(0, 2).map((l) => JSON.stringify(l)).join('\n') + '\n');
    const first = await exportSandboxEvidence({
      db: dbSplit,
      viewerBase: 'http://viewer.local',
      fetchImpl: makeViewerFetch({ totalFacts: 1, eventPages: [[]] }),
      containerId: CONTAINER,
      projectId: PROJECT,
      transcriptsDir: splitTxDir,
    });
    assert.equal(first.complete, false, 'unlinked tool result during active tail must not report complete=true');
    assert.ok(first.incomplete_reasons.includes('missing_tool_results'));
    assert.equal(first.coverage_version, 2);
    assert.equal(first.coverage.tool_results.expected, 1);
    assert.equal(first.coverage.tool_results.linked, 0);

    // Stage 2: append Read result + second Edit block under SAME requestId + Edit result + end_turn
    writeFileSync(splitFile, allLines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const second = await exportSandboxEvidence({
      db: dbSplit,
      viewerBase: 'http://viewer.local',
      fetchImpl: makeViewerFetch({ totalFacts: 1, eventPages: [[]] }),
      containerId: CONTAINER,
      projectId: PROJECT,
      transcriptsDir: splitTxDir,
    });
    assert.equal(second.complete, true);
    assert.equal(second.coverage.tool_results.expected, 2);
    assert.equal(second.coverage.tool_results.linked, 2);
    assert.equal(second.coverage.turns.active, 0);

    // Stage 3: repeated export stays idempotent
    const third = await exportSandboxEvidence({
      db: dbSplit,
      viewerBase: 'http://viewer.local',
      fetchImpl: makeViewerFetch({ totalFacts: 1, eventPages: [[]] }),
      containerId: CONTAINER,
      projectId: PROJECT,
      transcriptsDir: splitTxDir,
    });
    assert.equal(third.complete, true);

    // Control: one-shot export of all lines
    const control = await exportSandboxEvidence({
      db: dbOneShot,
      viewerBase: 'http://viewer.local',
      fetchImpl: makeViewerFetch({ totalFacts: 1, eventPages: [[]] }),
      containerId: CONTAINER,
      projectId: PROJECT,
      transcriptsDir: oneShotTxDir,
    });
    assert.equal(control.complete, true);

    const summarize = (store) => store.db.prepare(`
      SELECT t.external_call_id, t.tool_name, t.arguments_sha, t.reported_result_sha,
             (SELECT p.sha IS NOT NULL FROM agent_payloads p WHERE p.sha = t.reported_result_sha) AS payload_ok,
             (SELECT tr.status FROM agent_turns tr JOIN agent_exchanges ex ON ex.turn_id = tr.id WHERE ex.id = t.exchange_id) AS turn_status
      FROM agent_tool_calls t
      ORDER BY t.output_index, t.external_call_id
    `).all();
    assert.deepEqual(summarize(dbSplit), summarize(dbOneShot));
    assert.equal(dbSplit.stats().exchanges, dbOneShot.stats().exchanges);
  } finally {
    dbSplit.close();
    dbOneShot.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('truncated proxy transcript discloses missing_tool_results and heals from guest agentHomes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-rt05-repro-'));
  const db = openEvidenceStore(join(dir, 'evidence.db'));
  const transcriptsDir = join(dir, 'claude-code');
  const guestHome = join(dir, 'home-agent');
  const uuidA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const uuidB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  mkdirSync(join(transcriptsDir, PROJECT), { recursive: true });
  mkdirSync(join(guestHome, 'a', '.claude', 'projects', '-workspace'), { recursive: true });
  mkdirSync(join(guestHome, 'b', '.claude', 'projects', '-workspace'), { recursive: true });

  const makeSessionLines = (uuid, reqEdit, callEdit, reqEnd, text) => [
    { type: 'user', sessionId: uuid, timestamp: '2026-12-17T04:03:00.000Z', message: { role: 'user', content: 'Edit summary' } },
    { type: 'assistant', sessionId: uuid, timestamp: '2026-12-17T04:03:01.000Z', requestId: reqEdit,
      message: { id: `msg_${reqEdit}`, role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: callEdit, name: 'Edit', input: { file_path: '/workspace/summary_shared.md' } }],
        usage: { input_tokens: 10, output_tokens: 5 } } },
    { type: 'user', sessionId: uuid, timestamp: '2026-12-17T04:03:02.000Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: callEdit, content: `edited ${uuid}` }] } },
    { type: 'assistant', sessionId: uuid, timestamp: '2026-12-17T04:03:03.000Z', requestId: reqEnd,
      message: { id: `msg_${reqEnd}`, role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'end_turn',
        content: [{ type: 'text', text }],
        usage: { input_tokens: 15, output_tokens: 4 } } },
  ];
  const fullA = makeSessionLines(uuidA, 'req_a1', 'toolu_edit_a', 'req_a2', 'Session A done');
  const fullB = makeSessionLines(uuidB, 'req_b1', 'toolu_edit_b', 'req_b2', 'Session B done');

  // Proxy cache stopped right after Edit proposals (simulating dropped PostToolUse/Stop hooks on RT-05)
  writeFileSync(join(transcriptsDir, PROJECT, `${uuidA}.jsonl`), fullA.slice(0, 2).map((l) => JSON.stringify(l)).join('\n') + '\n');
  writeFileSync(join(transcriptsDir, PROJECT, `${uuidB}.jsonl`), fullB.slice(0, 2).map((l) => JSON.stringify(l)).join('\n') + '\n');
  // Guest home files on disk have the complete transcripts
  writeFileSync(join(guestHome, 'a', '.claude', 'projects', '-workspace', `${uuidA}.jsonl`), fullA.map((l) => JSON.stringify(l)).join('\n') + '\n');
  writeFileSync(join(guestHome, 'b', '.claude', 'projects', '-workspace', `${uuidB}.jsonl`), fullB.map((l) => JSON.stringify(l)).join('\n') + '\n');

  try {
    // Without agentHomes: must disclose incomplete tool results (never silently claim complete=true)
    const truncated = await exportSandboxEvidence({
      db,
      viewerBase: 'http://viewer.local',
      fetchImpl: makeViewerFetch({ totalFacts: 1, eventPages: [[]] }),
      containerId: CONTAINER,
      projectId: PROJECT,
      transcriptsDir,
    });
    assert.equal(truncated.complete, false);
    assert.ok(truncated.incomplete_reasons.includes('missing_tool_results'));
    assert.equal(truncated.coverage.tool_results.expected, 2);
    assert.equal(truncated.coverage.tool_results.linked, 0);
    assert.equal(truncated.coverage.tool_results.missing, 2);
    assert.equal(truncated.coverage.turns.active, 2);

    // With agentHomes: heals both sessions from full guest transcripts, links both Edit results, completes both turns
    const healed = await exportSandboxEvidence({
      db,
      viewerBase: 'http://viewer.local',
      fetchImpl: makeViewerFetch({ totalFacts: 1, eventPages: [[]] }),
      containerId: CONTAINER,
      projectId: PROJECT,
      transcriptsDir,
      agentHomes: [guestHome],
    });
    assert.equal(healed.complete, true);
    assert.deepEqual(healed.incomplete_reasons, []);
    assert.equal(healed.coverage.tool_results.expected, 2);
    assert.equal(healed.coverage.tool_results.linked, 2);
    assert.equal(healed.coverage.tool_results.missing, 0);
    assert.equal(healed.coverage.turns.active, 0);
    assert.equal(db.toolCallResult('toolu_edit_a', { sessionId: `${PROJECT}:${uuidA}` })?.output, `edited ${uuidA}`);
    assert.equal(db.toolCallResult('toolu_edit_b', { sessionId: `${PROJECT}:${uuidB}` })?.output, `edited ${uuidB}`);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recordToolResult refuses ambiguous bare-sandbox match when two sessions share an external_call_id', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-ambig-res-'));
  const db = openEvidenceStore(join(dir, 'evidence.db'));
  const sessA = `${PROJECT}:11111111-1111-4111-8111-111111111111`;
  const sessB = `${PROJECT}:22222222-2222-4222-8222-222222222222`;
  const mk = (spanId, sessionId, ts) => ({
    event_type: 'model.exchange', span_id: spanId, trace_id: `t-${spanId}`, session_id: sessionId,
    session_started_at: new Date(ts).toISOString(), provider: 'claude-code', route: '/v1/messages', method: 'POST',
    timestamp: new Date(ts).toISOString(), completed_at: new Date(ts + 50).toISOString(),
    request: { payload: { model: 'claude-opus-5-5', input: [{ role: 'user', type: 'message', content: 'hi' }] } },
    response: { status: 200, payload: { status: 'completed', output: [{ type: 'function_call', call_id: 'shared_call_id', name: 'Edit', arguments: '{}' }] } },
  });
  try {
    db.recordExchange(mk('sp-a', sessA, 1_790_000_000_000));
    db.recordExchange(mk('sp-b', sessB, 1_790_000_001_000));
    const item = { type: 'function_call_output', call_id: 'shared_call_id', output: 'ok', status: 'completed' };
    assert.equal(db.recordToolResult('shared_call_id', item, { sessionId: PROJECT }), null, 'bare sandbox lookup must refuse ambiguous cross-session attachment');
    assert.ok(db.recordToolResult('shared_call_id', item, { sessionId: sessA }), 'exact session lookup must attach cleanly');
    assert.equal(db.toolCallResult('shared_call_id', { sessionId: sessA })?.output, 'ok');
    assert.equal(db.toolCallResult('shared_call_id', { sessionId: sessB }), null);

    // Regression for #958 Finding 1: once session A is already answered, a duplicate bare-sandbox
    // result must NOT fall through and misattribute A's outcome to session B.
    const dupA = { type: 'function_call_output', call_id: 'shared_call_id', output: 'duplicate-from-A', status: 'completed' };
    assert.equal(db.recordToolResult('shared_call_id', dupA, { sessionId: PROJECT }), null, 'duplicate bare-sandbox result must never attach to session B');
    assert.equal(db.toolCallResult('shared_call_id', { sessionId: sessB }), null, 'session B must remain unlinked');
    assert.equal(db.toolCallResult('shared_call_id', { sessionId: sessA })?.output, 'ok', 'session A must keep its original result');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('exportSandboxEvidence distinguishes bridge_wrong_service and bridge_timeout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-bridge-ident-'));
  const db1 = openEvidenceStore(join(dir, 'wrong.db'));
  const db2 = openEvidenceStore(join(dir, 'timeout.db'));
  try {
    const viewerFetch = makeViewerFetch({ totalFacts: 1, eventPages: [[]] });
    const wrong = await exportSandboxEvidence({
      db: db1,
      viewerBase: 'http://viewer.local',
      bridgeBase: 'http://bridge.local',
      fetchImpl: async (url, init) => (String(url).startsWith('http://bridge.local')
        ? makeJsonResponse({ service: 'unrelated-http-server' }, 200)
        : viewerFetch(url, init)),
      containerId: CONTAINER,
      projectId: PROJECT,
    });
    assert.equal(wrong.complete, false);
    assert.equal(wrong.bridge?.reason, 'bridge_wrong_service');
    assert.ok(wrong.incomplete_reasons.includes('bridge_wrong_service'));

    const timedOut = await exportSandboxEvidence({
      db: db2,
      viewerBase: 'http://viewer.local',
      bridgeBase: 'http://bridge.local',
      bridgeTimeoutMs: 50,
      fetchImpl: async (url, init) => {
        if (String(url).startsWith('http://bridge.local')) {
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'TimeoutError';
          throw err;
        }
        return viewerFetch(url, init);
      },
      containerId: CONTAINER,
      projectId: PROJECT,
    });
    assert.equal(timedOut.complete, false);
    assert.equal(timedOut.bridge?.reason, 'bridge_timeout');
    assert.ok(timedOut.incomplete_reasons.includes('bridge_timeout'));
  } finally {
    db1.close();
    db2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('exportSandboxEvidence enforces requireTranscripts, requireClosedTurns, and bounded finalization wait', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-req-scope-'));
  const dbEmpty = openEvidenceStore(join(dir, 'empty.db'));
  const dbActive = openEvidenceStore(join(dir, 'active.db'));
  const dbDelayed = openEvidenceStore(join(dir, 'delayed.db'));
  const txDir = join(dir, 'tx');
  const delayedTxDir = join(dir, 'delayed-tx');
  const agentUuid = '44444444-4444-4444-8444-444444444444';
  mkdirSync(join(txDir, PROJECT), { recursive: true });
  mkdirSync(join(delayedTxDir, PROJECT), { recursive: true });

  const healthyFetch = async (url, init) => (String(url).startsWith('http://bridge.local')
    ? makeJsonResponse({ service: 'raytrace-bridge', version: 1 }, 200)
    : makeViewerFetch({ totalFacts: 1, eventPages: [[]] })(url, init));

  try {
    // 1. Healthy bridge + 0 transcripts with requireTranscripts=true -> incomplete
    const missingTx = await exportSandboxEvidence({
      db: dbEmpty,
      viewerBase: 'http://viewer.local',
      bridgeBase: 'http://bridge.local',
      fetchImpl: healthyFetch,
      containerId: CONTAINER,
      projectId: PROJECT,
      transcriptsDir: join(dir, 'no-such-dir'),
      requireTranscripts: true,
    });
    assert.equal(missingTx.complete, false);
    assert.ok(missingTx.incomplete_reasons.includes('missing_transcripts'));

    // 2. Healthy bridge + 1 linked result + 1 active turn with requireClosedTurns=true -> incomplete
    const activeLines = [
      { type: 'user', sessionId: agentUuid, timestamp: '2026-12-17T10:00:00.000Z', message: { role: 'user', content: 'Check' } },
      { type: 'assistant', sessionId: agentUuid, timestamp: '2026-12-17T10:00:01.000Z', requestId: 'req_act',
        message: { id: 'msg_act', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'toolu_act', name: 'Read', input: { file_path: '/workspace/a.py' } }],
          usage: { input_tokens: 10, output_tokens: 5 } } },
      { type: 'user', sessionId: agentUuid, timestamp: '2026-12-17T10:00:02.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_act', content: 'ok' }] } },
    ];
    writeFileSync(join(txDir, PROJECT, `${agentUuid}.jsonl`), activeLines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const activeStatus = await exportSandboxEvidence({
      db: dbActive,
      viewerBase: 'http://viewer.local',
      bridgeBase: 'http://bridge.local',
      fetchImpl: healthyFetch,
      containerId: CONTAINER,
      projectId: PROJECT,
      transcriptsDir: txDir,
      requireTranscripts: true,
      requireClosedTurns: true,
    });
    assert.equal(activeStatus.complete, false);
    assert.ok(activeStatus.incomplete_reasons.includes('active_turns_remaining'));
    assert.equal(activeStatus.coverage.turns.active, 1);

    // 3. Bounded finalization wait catches late end_turn arriving within finalizeWaitMs
    const delayedFile = join(delayedTxDir, PROJECT, `${agentUuid}.jsonl`);
    writeFileSync(delayedFile, activeLines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const timer = setTimeout(() => {
      const endLine = {
        type: 'assistant', sessionId: agentUuid, timestamp: '2026-12-17T10:00:03.000Z', requestId: 'req_done',
        message: { id: 'msg_done', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Finished.' }], usage: { input_tokens: 12, output_tokens: 3 } },
      };
      writeFileSync(delayedFile, [...activeLines, endLine].map((l) => JSON.stringify(l)).join('\n') + '\n');
    }, 60);
    try {
      const settled = await exportSandboxEvidence({
        db: dbDelayed,
        viewerBase: 'http://viewer.local',
        bridgeBase: 'http://bridge.local',
        fetchImpl: healthyFetch,
        containerId: CONTAINER,
        projectId: PROJECT,
        transcriptsDir: delayedTxDir,
        requireTranscripts: true,
        requireClosedTurns: true,
        finalizeWaitMs: 600,
        finalizePollMs: 30,
      });
      assert.equal(settled.complete, true);
      assert.equal(settled.coverage.turns.active, 0);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    dbEmpty.close();
    dbActive.close();
    dbDelayed.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('guest transcript recovery ignores historical/unrelated projects and flags divergent copies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-guest-scope-'));
  const db = openEvidenceStore(join(dir, 'evidence.db'));
  const transcriptsDir = join(dir, 'claude-code');
  const guestHome = join(dir, 'home-agent');
  const validUuid = '55555555-5555-4555-8555-555555555555';
  const oldUuid = '66666666-6666-4666-8666-666666666666';
  const otherProjUuid = '77777777-7777-4777-8777-777777777777';
  const divUuid = '88888888-8888-4888-8888-888888888888';

  mkdirSync(join(transcriptsDir, PROJECT), { recursive: true });
  mkdirSync(join(guestHome, '.claude', 'projects', '-workspace'), { recursive: true });
  mkdirSync(join(guestHome, '.claude', 'projects', '-other-project'), { recursive: true });

  const mkSimple = (uuid, req, call, ts, text = 'ok') => [
    { type: 'user', sessionId: uuid, timestamp: ts, message: { role: 'user', content: 'Run' } },
    { type: 'assistant', sessionId: uuid, timestamp: ts, requestId: req,
      message: { id: `m_${req}`, role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: call, name: 'Read', input: { file_path: '/workspace/x.py' } }],
        usage: { input_tokens: 10, output_tokens: 4 } } },
    { type: 'user', sessionId: uuid, timestamp: ts,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: call, content: text }] } },
  ];

  // Valid session in -workspace (proxy truncated, guest full)
  const validFull = mkSimple(validUuid, 'req_v1', 'toolu_v1', '2026-12-17T12:00:01.000Z');
  writeFileSync(join(transcriptsDir, PROJECT, `${validUuid}.jsonl`), validFull.slice(0, 2).map((l) => JSON.stringify(l)).join('\n') + '\n');
  writeFileSync(join(guestHome, '.claude', 'projects', '-workspace', `${validUuid}.jsonl`), validFull.map((l) => JSON.stringify(l)).join('\n') + '\n');

  // Historical unrelated session from yesterday sitting in reused HOME under -workspace
  const oldLines = mkSimple(oldUuid, 'req_old', 'toolu_old', '2026-12-10T01:00:00.000Z');
  writeFileSync(join(guestHome, '.claude', 'projects', '-workspace', `${oldUuid}.jsonl`), oldLines.map((l) => JSON.stringify(l)).join('\n') + '\n');

  // Unrelated project slug (-other-project)
  const otherProjLines = mkSimple(otherProjUuid, 'req_oth', 'toolu_oth', '2026-12-17T12:00:02.000Z');
  writeFileSync(join(guestHome, '.claude', 'projects', '-other-project', `${otherProjUuid}.jsonl`), otherProjLines.map((l) => JSON.stringify(l)).join('\n') + '\n');

  // Divergent guest copy: larger than proxy cache, but does NOT contain proxy cache's req_orig
  const divProxy = mkSimple(divUuid, 'req_orig', 'toolu_orig', '2026-12-17T12:00:03.000Z');
  const divGuest = mkSimple(divUuid, 'req_different', 'toolu_different', '2026-12-17T12:00:03.000Z', 'x'.repeat(500));
  writeFileSync(join(transcriptsDir, PROJECT, `${divUuid}.jsonl`), divProxy.map((l) => JSON.stringify(l)).join('\n') + '\n');
  writeFileSync(join(guestHome, '.claude', 'projects', '-workspace', `${divUuid}.jsonl`), divGuest.map((l) => JSON.stringify(l)).join('\n') + '\n');

  try {
    const status = await exportSandboxEvidence({
      db,
      viewerBase: 'http://viewer.local',
      fetchImpl: makeViewerFetch({ totalFacts: 1, eventPages: [[]] }),
      containerId: CONTAINER,
      projectId: PROJECT,
      transcriptsDir,
      agentHomes: [guestHome],
      workspaceSlug: '-workspace',
      sessionStartedAfterMs: Date.parse('2026-12-17T11:55:00.000Z'),
    });
    // Divergent copy must be flagged and keep proxy cache intact
    assert.equal(status.complete, false);
    assert.ok(status.incomplete_reasons.includes('transcript_divergent_copy'));
    assert.equal(status.transcripts.skipped_unrelated, 1, 'old historical session must be skipped');

    const recordedCalls = db.db.prepare('SELECT external_call_id FROM agent_tool_calls ORDER BY external_call_id').all().map((r) => r.external_call_id);
    assert.deepEqual(recordedCalls, ['toolu_orig', 'toolu_v1'], 'neither old historical, unrelated project, nor divergent guest calls may be ingested');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('exportSandboxEvidence rejects empty transcripts, missing expected sessions, and same-ID conflicting content', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-integrity-'));
  const dbEmptyFile = openEvidenceStore(join(dir, 'empty-file.db'));
  const dbMissingSess = openEvidenceStore(join(dir, 'missing-sess.db'));
  const dbConflict = openEvidenceStore(join(dir, 'conflict.db'));
  const uuidA = '99999999-1111-4111-8111-111111111111';
  const uuidB = '99999999-2222-4222-8222-222222222222';

  const healthyFetch = async (url, init) => (String(url).startsWith('http://bridge.local')
    ? makeJsonResponse({ service: 'raytrace-bridge', version: 1 }, 200)
    : makeViewerFetch({ totalFacts: 1, eventPages: [[]] })(url, init));

  try {
    // 1. Empty 0-byte transcript file with requireTranscripts=true -> incomplete
    const emptyTxDir = join(dir, 'empty-tx');
    mkdirSync(join(emptyTxDir, PROJECT), { recursive: true });
    writeFileSync(join(emptyTxDir, PROJECT, `${uuidA}.jsonl`), '');
    const emptyRes = await exportSandboxEvidence({
      db: dbEmptyFile,
      viewerBase: 'http://viewer.local',
      bridgeBase: 'http://bridge.local',
      fetchImpl: healthyFetch,
      containerId: CONTAINER,
      projectId: PROJECT,
      transcriptsDir: emptyTxDir,
      requireTranscripts: true,
      requireClosedTurns: true,
    });
    assert.equal(emptyRes.complete, false, 'empty 0-byte transcript file must not report complete=true');
    assert.ok(emptyRes.incomplete_reasons.includes('empty_transcript'));
    assert.ok(emptyRes.incomplete_reasons.includes('missing_transcripts'));

    // 2. Two expected sessions, only one captured and closed -> incomplete with missing_sessions=[uuidB]
    const partialTxDir = join(dir, 'partial-tx');
    mkdirSync(join(partialTxDir, PROJECT), { recursive: true });
    const completeA = [
      { type: 'user', sessionId: uuidA, timestamp: '2026-12-17T14:00:00.000Z', message: { role: 'user', content: 'Hi' } },
      { type: 'assistant', sessionId: uuidA, timestamp: '2026-12-17T14:00:01.000Z', requestId: 'req_a',
        message: { id: 'msg_a', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'toolu_a', name: 'Read', input: { file_path: '/workspace/a.py' } }],
          usage: { input_tokens: 10, output_tokens: 4 } } },
      { type: 'user', sessionId: uuidA, timestamp: '2026-12-17T14:00:02.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_a', content: 'ok' }] } },
      { type: 'assistant', sessionId: uuidA, timestamp: '2026-12-17T14:00:03.000Z', requestId: 'req_a_end',
        message: { id: 'msg_a_end', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 12, output_tokens: 2 } } },
    ];
    writeFileSync(join(partialTxDir, PROJECT, `${uuidA}.jsonl`), completeA.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const partialRes = await exportSandboxEvidence({
      db: dbMissingSess,
      viewerBase: 'http://viewer.local',
      bridgeBase: 'http://bridge.local',
      fetchImpl: healthyFetch,
      containerId: CONTAINER,
      projectId: PROJECT,
      transcriptsDir: partialTxDir,
      expectedSessionIds: [uuidA, uuidB],
      requireTranscripts: true,
      requireClosedTurns: true,
    });
    assert.equal(partialRes.complete, false, 'missing second expected session must fail completeness');
    assert.ok(partialRes.incomplete_reasons.includes('missing_expected_sessions'));
    assert.deepEqual(partialRes.transcripts.missing_sessions, [uuidB]);

    // 3. Same sessionId, requestId, tool_use.id, but conflicting tool_result content in larger guest copy (#958 Finding B)
    const conflictProxyDir = join(dir, 'conflict-proxy');
    const conflictGuestHome = join(dir, 'conflict-home');
    mkdirSync(join(conflictProxyDir, PROJECT), { recursive: true });
    mkdirSync(join(conflictGuestHome, '.claude', 'projects', '-workspace'), { recursive: true });
    writeFileSync(join(conflictProxyDir, PROJECT, `${uuidA}.jsonl`), completeA.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const tamperedGuest = structuredClone(completeA);
    tamperedGuest[2].message.content[0].content = 'TAMPERED_'.repeat(60);
    writeFileSync(join(conflictGuestHome, '.claude', 'projects', '-workspace', `${uuidA}.jsonl`), tamperedGuest.map((l) => JSON.stringify(l)).join('\n') + '\n');

    const conflictRes = await exportSandboxEvidence({
      db: dbConflict,
      viewerBase: 'http://viewer.local',
      bridgeBase: 'http://bridge.local',
      fetchImpl: healthyFetch,
      containerId: CONTAINER,
      projectId: PROJECT,
      transcriptsDir: conflictProxyDir,
      agentHomes: [conflictGuestHome],
      workspaceSlug: '-workspace',
      requireTranscripts: true,
      requireClosedTurns: true,
    });
    assert.equal(conflictRes.complete, false, 'conflicting tool_result with identical IDs must be flagged');
    assert.ok(conflictRes.incomplete_reasons.includes('transcript_divergent_copy'));
    assert.equal(
      dbConflict.toolCallResult('toolu_a', { sessionId: `${PROJECT}:${uuidA}` })?.output,
      'ok',
      'original proxy tool_result must be preserved instead of replaced by tampered guest copy',
    );

    // 4. Equal-sized conflicting guest copy ("ok" vs "no") and smaller conflicting copy must ALSO be flagged
    const dbEqualConflict = openEvidenceStore(join(dir, 'equal-conflict.db'));
    const dbCountShort = openEvidenceStore(join(dir, 'count-short.db'));
    try {
      const eqGuestHome = join(dir, 'equal-conflict-home');
      mkdirSync(join(eqGuestHome, '.claude', 'projects', '-workspace'), { recursive: true });
      const equalTampered = structuredClone(completeA);
      equalTampered[2].message.content[0].content = 'no';
      writeFileSync(
        join(eqGuestHome, '.claude', 'projects', '-workspace', `${uuidA}.jsonl`),
        equalTampered.map((l) => JSON.stringify(l)).join('\n') + '\n',
      );
      const eqRes = await exportSandboxEvidence({
        db: dbEqualConflict,
        viewerBase: 'http://viewer.local',
        bridgeBase: 'http://bridge.local',
        fetchImpl: healthyFetch,
        containerId: CONTAINER,
        projectId: PROJECT,
        transcriptsDir: conflictProxyDir,
        agentHomes: [eqGuestHome],
        workspaceSlug: '-workspace',
        requireTranscripts: true,
        requireClosedTurns: true,
      });
      assert.equal(eqRes.complete, false, 'equal-sized conflicting guest transcript ("ok" vs "no") must fail completeness');
      assert.ok(eqRes.incomplete_reasons.includes('transcript_divergent_copy'));
      assert.equal(dbEqualConflict.toolCallResult('toolu_a', { sessionId: `${PROJECT}:${uuidA}` })?.output, 'ok');

      // 5. expectedSessionCount=2 with only 1 captured session (e.g. second launch had empty stdout) -> incomplete
      const countRes = await exportSandboxEvidence({
        db: dbCountShort,
        viewerBase: 'http://viewer.local',
        bridgeBase: 'http://bridge.local',
        fetchImpl: healthyFetch,
        containerId: CONTAINER,
        projectId: PROJECT,
        transcriptsDir: partialTxDir,
        expectedSessionIds: [uuidA],
        expectedSessionCount: 2,
        requireTranscripts: true,
        requireClosedTurns: true,
      });
      assert.equal(countRes.complete, false, 'fewer usable transcripts than expectedSessionCount must fail completeness');
      assert.ok(countRes.incomplete_reasons.includes('missing_expected_sessions'));
      assert.equal(countRes.coverage.transcripts.expected_count, 2);
      assert.equal(countRes.coverage.transcripts.usable, 1);

      // 6. Larger (byte-padded) but strictly less-complete guest copy must NEVER override richer proxy copy
      const dbRichProxy = openEvidenceStore(join(dir, 'rich-proxy.db'));
      try {
        const richProxyDir = join(dir, 'rich-proxy-tx');
        const paddedGuestHome = join(dir, 'padded-guest-home');
        mkdirSync(join(richProxyDir, PROJECT), { recursive: true });
        mkdirSync(join(paddedGuestHome, '.claude', 'projects', '-workspace'), { recursive: true });
        const proxyRichLines = [
          { type: 'user', sessionId: uuidA, timestamp: '2026-12-17T14:00:00.000Z', message: { role: 'user', content: 'Read and edit' } },
          { type: 'assistant', sessionId: uuidA, timestamp: '2026-12-17T14:00:01.000Z', requestId: 'req_both',
            message: { id: 'msg_both', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'tool_use',
              content: [
                { type: 'tool_use', id: 'toolu_read_pad', name: 'Read', input: { file_path: '/workspace/a.py' } },
                { type: 'tool_use', id: 'toolu_edit_pad', name: 'Edit', input: { file_path: '/workspace/a.py' } },
              ],
              usage: { input_tokens: 10, output_tokens: 6 } } },
          { type: 'user', sessionId: uuidA, timestamp: '2026-12-17T14:00:02.000Z',
            message: { role: 'user', content: [
              { type: 'tool_result', tool_use_id: 'toolu_read_pad', content: 'ok' },
              { type: 'tool_result', tool_use_id: 'toolu_edit_pad', content: 'edited' },
            ] } },
          { type: 'assistant', sessionId: uuidA, timestamp: '2026-12-17T14:00:03.000Z', requestId: 'req_both_end',
            message: { id: 'msg_both_end', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn',
              content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 12, output_tokens: 2 } } },
        ];
        const guestLessLines = [
          proxyRichLines[0],
          { type: 'assistant', sessionId: uuidA, timestamp: '2026-12-17T14:00:01.000Z', requestId: 'req_both',
            message: { id: 'msg_both', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'tool_use',
              content: [{ type: 'tool_use', id: 'toolu_read_pad', name: 'Read', input: { file_path: '/workspace/a.py' } }],
              usage: { input_tokens: 10, output_tokens: 4 } } },
          { type: 'user', sessionId: uuidA, timestamp: '2026-12-17T14:00:02.000Z',
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_read_pad', content: 'ok' }] } },
          proxyRichLines[3],
        ];
        const proxyText = proxyRichLines.map((l) => JSON.stringify(l)).join('\n') + '\n';
        // Pad each guest JSONL line with trailing spaces so guest file has MORE bytes and same 4-line count
        const guestText = guestLessLines.map((l) => `${JSON.stringify(l)}${' '.repeat(400)}`).join('\n') + '\n';
        assert.ok(Buffer.byteLength(guestText) > Buffer.byteLength(proxyText), 'guest copy must be larger in bytes');
        writeFileSync(join(richProxyDir, PROJECT, `${uuidA}.jsonl`), proxyText);
        writeFileSync(join(paddedGuestHome, '.claude', 'projects', '-workspace', `${uuidA}.jsonl`), guestText);

        const richRes = await exportSandboxEvidence({
          db: dbRichProxy,
          viewerBase: 'http://viewer.local',
          bridgeBase: 'http://bridge.local',
          fetchImpl: healthyFetch,
          containerId: CONTAINER,
          projectId: PROJECT,
          transcriptsDir: richProxyDir,
          agentHomes: [paddedGuestHome],
          workspaceSlug: '-workspace',
          requireTranscripts: true,
          requireClosedTurns: true,
        });
        assert.equal(richRes.complete, true);
        assert.equal(richRes.coverage.tool_calls.captured, 2, 'strictly richer proxy copy must be selected over larger less-complete guest copy');
        assert.equal(richRes.coverage.tool_results.linked, 2);
      } finally {
        dbRichProxy.close();
      }
    } finally {
      dbEqualConflict.close();
      dbCountShort.close();
    }
  } finally {
    dbEmptyFile.close();
    dbMissingSess.close();
    dbConflict.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
