import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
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
