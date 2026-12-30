import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureHealth } from './capture-health.mjs';
import { processEvents, SandboxTracker } from './gvisor-forwarder.mjs';
import { openEvidenceStore } from './evidence-store.mjs';

const sessionId = 'rtp-' + 'a'.repeat(32), container_id = 'b'.repeat(64);
const token = '1'.repeat(32);
const origin = { container_id, source_instance_id: 'boot', source_connection_id: 'conn' };
const marker = { ...origin, kind: 'watch_ended', event_id: 4, watch_end_id: token,
  received_ms: 1050, recorded_at_ms: 1000 };
const stream = { container_id, collector_id: 'boot', id: 'conn', clock_measured: true,
  started_ms: 200, heartbeat_ms: 1090, ended_ms: null,
  source_started_ms: 250, source_heartbeat_ms: 1140, source_open_heartbeat_ms: 1140, source_ended_ms: null };
const checkpoint = { container_id, source_instance_id: 'boot', cursor: 4,
  forwarded_through_ms: 1090, source_forwarded_through_ms: 1140 };

function read(extra = {}) {
  return captureHealth({ sessionId, streams: [stream], checkpoints: [checkpoint], since: 300,
    until: 800, now: 1200, throughWatchEnd: true, events: [marker], ...extra });
}

test('only the exact trusted marker is kept as a boundary and excluded from command attribution', async () => {
  const exec = { ...origin, kind: 'exec_succeeded', executable: '/bin/true',
    argv: ['/bin/true', 'raytrace-watch-end', token], event_id: 1, received_ms: 1050,
    timestamp_ns: '1050000000', pid: 42 };
  const ingested = [], recorded = [];
  await processEvents([
    { ...exec, argv: ['/bin/true', 'raytrace-watch-end', 'other'], pid: 41 },
    { ...exec, event_id: 2 },
    { ...exec, kind: 'exec_failed', event_id: 3 },
    { ...exec, argv: [...exec.argv, 'extra'], pid: 43, event_id: 4 },
  ], { sessionId, tracker: new SandboxTracker(), clock: { measured: true, offsetMs: 50 },
    watchEndIds: new Set([token]), finish: () => {}, ingest: rows => ingested.push(...rows),
    recordCapture: ({ raw }) => recorded.push(raw) });
  assert.equal(ingested.length, 2);
  assert.deepEqual(recorded.filter(e => e.kind === 'watch_ended').map(e => [e.event_id, e.recorded_at_ms]), [[2, 1000]]);
});

test('explicit watch ends use raw coverage and the first event for an ID', () => {
  const moved = { ...stream, heartbeat_ms: 980, started_ms: 90 };
  const result = read({ streams: [moved], checkpoints: [{ ...checkpoint, forwarded_through_ms: 980 }],
    events: [{ ...marker, event_id: 5, recorded_at_ms: 1020, received_ms: 1070 }, marker] });
  assert.deepEqual(result.watch, { endedAt: 1000, history: 'no_known_gaps', issues: [] });
  assert.equal(result.checkedInterval.until, 1000);
  for (const patch of [
    { streams: [{ ...stream, source_open_heartbeat_ms: 1050 }] },
    { checkpoints: [{ ...checkpoint, source_forwarded_through_ms: 1050 }] },
    { checkpoints: [{ ...checkpoint, cursor: 3 }] },
    { checkpoints: [{ ...checkpoint, container_id: 'other' }] },
    { streams: [stream, { ...stream, id: 'other' }] },
  ]) assert.equal(read(patch).watch.history, 'unknown');
  assert.equal(read({ until: 1000 }).watch.endedAt, null);
  assert.equal(read({ nextRunAt: 1000 }).watch.endedAt, 1000);
  assert.equal(read({ nextRunAt: 1000 }).checkedInterval.until, 999);
  assert.equal(read({ streams: [{ ...stream, source_ended_ms: 1050, ended_ms: 990 }] }).watch.endedAt, 990);
  assert.equal(read({ events: [] }).watch.endedAt, null);
});

test('source gaps at the boundary count and later gaps stay outside the watch', () => {
  const gap = { ...origin, kind: 'collection_gap', event_id: 7, received_ms: 1080,
    recorded_at_ms: 1120, dropped_delta: 2 };
  assert.equal(read({ events: [marker, { ...gap, gap_from_ms_source: 1050 }] }).watch.history, 'gaps_detected');
  assert.equal(read({ events: [marker, { ...gap, gap_from_ms_source: 1051 }] }).watch.history, 'no_known_gaps');
  assert.equal(read({ events: [marker, { ...gap, kind: 'collector_disconnected', received_ms: 1050 }] }).watch.endedAt, null);
});

test('a gap spanning the marker keeps its source start when the clock is unavailable', async () => {
  const raw = { ...origin, kind: 'collection_gap', event_id: 5, received_ms: 1070,
    gap_from_ms: 1050, dropped_delta: 1 };
  const recorded = [];
  await processEvents([raw], { sessionId, tracker: new SandboxTracker(), clock: { measured: false },
    recordCapture: ({ raw }) => recorded.push(raw) });
  assert.equal(recorded[0].gap_from_ms_source, 1050);
  assert.equal(read({ events: [marker, ...recorded] }).watch.history, 'gaps_detected');
});

test('persisted marker and source watermarks survive another poll and clock change', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-adapter-watch-'));
  const db = openEvidenceStore(join(dir, 'evidence.db'));
  try {
    const save = (coverage, cursor) => db.saveCaptureProgress({ containerId: container_id,
      projectId: sessionId, sourceId: 'boot', cursor, coverage });
    const status = () => db.captureHealth(sessionId, { since: 300, until: 800, throughWatchEnd: true }).watch;
    const event = { containerId: container_id, projectId: sessionId, raw: marker };
    db.recordCaptureEvent(event);
    db.recordCaptureEvent({ ...event, raw: { ...marker, recorded_at_ms: 1025 } });
    save({ ...checkpoint, streams: [stream] }, 4);
    const first = status();
    assert.deepEqual(first, { endedAt: 1000, history: 'no_known_gaps', issues: [] });
    save({ ...checkpoint, forwarded_through_ms: 980,
      streams: [{ ...stream, heartbeat_ms: 980, source_ended_ms: 1200, ended_ms: 990 }] }, 5);
    assert.deepEqual(status(), first);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
