import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEvidenceStore } from './evidence-store.mjs';
import { startGvisorForwarder } from './gvisor-forwarder.mjs';

const SESSION = 'rtp-' + 'c'.repeat(32), BOX = 'd'.repeat(64);
const open = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-health-stop-'));
  const db = openEvidenceStore(join(dir, 'evidence.db'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return db;
};

test('a stopped sandbox keeps its end and its health when the clock estimate changes', async (t) => {
  const db = open(t);
  // In the sandbox's clock: a run at 0-1 s, stopped at 5 s. Only the offset changes below.
  const start = Date.now() - 60_000, stop = start + 5000;
  let offset = 0;
  const close = { event_id: 1, kind: 'collector_disconnected', container_id: BOX, received_ms: stop, source_instance_id: 'boot', source_connection_id: 'conn' };
  const forwarder = startGvisorForwarder({ ingest: async () => new Map(), finish: async () => true, log: () => {}, pollMs: 60_000, discoverMs: 60_000, initialDelayMs: 60_000,
    listProjects: async () => [{ id: SESSION, container_id: BOX }],
    recordCapture: (row) => db.recordCaptureEvent(row), saveProgress: (row) => db.saveCaptureProgress(row), loadCheckpoint: (box, source) => db.captureCheckpoint(box, source),
    fetchImpl: async (url) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === '/time') return { ok: true, json: async () => ({ realtime_ns: String(BigInt(Date.now() + offset) * 1_000_000n) }) };
      if (pathname === '/coverage') return { ok: true, json: async () => ({ source_instance_id: 'boot', latest: 1, heartbeat_ms: Date.now(),
        streams: [{ id: 'conn', collector_id: 'boot', container_id: BOX, started_ms: start - 1000, ended_ms: stop, heartbeat_ms: stop }] }) };
      if (pathname === '/events') return { ok: true, json: async () => ({ events: Number(searchParams.get('after')) < 1 ? [close] : [] }) };
      throw new Error('unexpected ' + url);
    } });
  t.after(() => forwarder.stop());
  const read = async () => {
    // Five samples: the forwarder uses the best of its last five.
    for (let i = 0; i < 5; i++) await forwarder.discover();
    await forwarder.poll();
    return db.captureHealth(SESSION, { since: start, until: start + 1000, throughWatchEnd: true }).watch;
  };
  const first = await read();
  assert.equal(first.history, 'no_known_gaps');
  assert.ok(Math.abs(first.endedAt - stop) < 100, `ended ${first.endedAt - stop} ms off`);
  for (offset of [19, -19, 3000, -3000]) assert.deepEqual(await read(), first, `offset ${offset}`);
});

const save = (db, stream, extra = {}) => db.saveCaptureProgress({ containerId: BOX, projectId: SESSION, sourceId: 'boot', cursor: 1,
  coverage: { source_instance_id: 'boot', checked_at_ms: 2000, forwarded_through_ms: 2000, streams: [{ id: 'conn', collector_id: 'boot', clock_measured: true, ...stream }], ...extra } });
const watch = (db) => db.captureHealth(SESSION, { since: 200, until: 800, now: 3000, throughWatchEnd: true }).watch;

test('an open stream keeps moving until it ends', (t) => {
  const db = open(t);
  const during = () => db.captureHealth(SESSION, { since: 200, until: 800, now: 3000 }).history;
  save(db, { started_ms: 100, heartbeat_ms: 700, ended_ms: null });
  assert.equal(during(), 'unknown', 'the heartbeat has not passed the interval');
  save(db, { started_ms: 100, heartbeat_ms: 900, ended_ms: null });
  assert.equal(during(), 'no_known_gaps');
  assert.equal(watch(db).endedAt, null);
  save(db, { started_ms: 101, heartbeat_ms: 1000, ended_ms: 1000 });
  assert.deepEqual(watch(db), { endedAt: 1000, issues: [], history: 'no_known_gaps' });
});

test('an end first saved without a measured clock is replaced by a measured one, and not the reverse', (t) => {
  const db = open(t);
  save(db, { started_ms: 100, heartbeat_ms: 4000, ended_ms: 4000, clock_measured: false });
  assert.equal(watch(db).history, 'unknown');
  save(db, { started_ms: 100, heartbeat_ms: 1000, ended_ms: 1000 });
  assert.deepEqual(watch(db), { endedAt: 1000, issues: [], history: 'no_known_gaps' });
  save(db, { started_ms: 100, heartbeat_ms: 4000, ended_ms: 4000, clock_measured: false });
  assert.deepEqual(watch(db), { endedAt: 1000, issues: [], history: 'no_known_gaps' });
});

test('one stream ending does not hold another, and other fields still update', (t) => {
  const db = open(t);
  save(db, { started_ms: 100, heartbeat_ms: 1000, ended_ms: 1000 });
  save(db, { id: 'next', started_ms: 1500, heartbeat_ms: 1800, ended_ms: null });
  save(db, { id: 'next', started_ms: 1500, heartbeat_ms: 2500, ended_ms: 2500 });
  save(db, { started_ms: 90, heartbeat_ms: 990, ended_ms: 990, capabilities: { processes: true, files: true, network: true } });
  assert.equal(watch(db).endedAt, 1000);
  assert.equal(db.captureHealth(SESSION, { since: 1600, until: 1700, throughWatchEnd: true }).watch.endedAt, 2500);
});
