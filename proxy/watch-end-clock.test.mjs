import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEvidenceStore } from './evidence-store.mjs';
import { exportSandboxEvidence } from './microvm-export.mjs';

const containerId = 'b'.repeat(64), projectId = 'rtp-' + 'a'.repeat(32);
const ID = '1'.repeat(32), LATER = '2'.repeat(32), OTHER = '3'.repeat(32);
const AHEAD = 5000; // the sandbox clock, in ms ahead of ours
const ns = ms => String(BigInt(ms) * 1_000_000n);

/** A sandbox whose agent finished at `t0`, with a watch end 40 s later. `clock` holds the
 * answers of `/time` in turn, the last one repeating. */
async function withSandbox(run) {
  const dir = mkdtempSync(join(tmpdir(), 'rt-watch-clock-'));
  const db = openEvidenceStore(join(dir, 'evidence.db'));
  const t0 = Date.now() - 60_000;
  const origin = { container_id: containerId, source_instance_id: 'boot', source_connection_id: 'conn' };
  const events = [];
  const mark = (id, at) => events.push({ ...origin, event_id: events.length + 1, kind: 'exec_succeeded', pid: 90 + events.length,
    ppid: 0, received_ms: t0 + at + AHEAD, timestamp_ns: ns(t0 + at + AHEAD), process_start_ns: ns(t0 + at + AHEAD),
    executable: '/bin/true', argv: ['/bin/true', 'raytrace-watch-end', id] });
  const coverage = () => ({ source_instance_id: 'boot', heartbeat_ms: t0 + 50_000 + AHEAD, latest: events.length, gaps: 0,
    streams: [{ id: 'conn', collector_id: 'boot', container_id: containerId, started_ms: t0 - 10_000 + AHEAD, ended_ms: null,
      heartbeat_ms: t0 + 50_000 + AHEAD, capabilities: { processes: true, files: true, network: true } }] });
  const exportWith = async (clock, watchEndIds = [ID], ahead = AHEAD) => {
    let reads = 0;
    const json = (body, status = 200) => ({ ok: status === 200, status, json: async () => body });
    const status = await exportSandboxEvidence({ db, containerId, projectId, watchEndIds, pollDelayMs: 1, fetchImpl: async target => {
      const { pathname, searchParams } = new URL(target);
      if (pathname === '/time') return clock[Math.min(reads++, clock.length - 1)] ? json({ realtime_ns: ns(Date.now() + ahead) }) : json({}, 503);
      if (pathname === '/coverage') return json(coverage());
      if (pathname === '/events') return json({ events: events.filter(e => e.event_id > Number(searchParams.get('after'))), next_after: null, coverage: coverage() });
      if (pathname === '/facts') return json({ facts: [], next_after: null, latest: 0, container_latest: 0, available: true });
      return json({}, 404);
    } });
    const { watch } = db.captureHealth(projectId, { since: t0 - 5000, until: t0, throughWatchEnd: true });
    return { reads, complete: status.complete, reasons: status.incomplete_reasons, history: watch.history,
      endedAt: watch.endedAt, after: watch.endedAt === null ? null : Math.round((watch.endedAt - t0) / 1000) };
  };
  try { await run({ db, mark, exportWith }); }
  finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
}
const kinds = db => db.db.prepare('SELECT event_kind AS kind, count(*) AS n FROM runtime_events GROUP BY 1').all().map(r => [r.kind, r.n]);

test('a clock that cannot be read once is read again before the export goes on', () => withSandbox(async ({ mark, exportWith }) => {
  mark(ID, 40_000);
  const { endedAt, ...result } = await exportWith([false, true]);
  assert.deepEqual(result, { reads: 2, complete: true, reasons: [], history: 'no_known_gaps', after: 40 });
}));

test('a watch end exported without a clock is said to be missing, and placed by the next export', () => withSandbox(async ({ db, mark, exportWith }) => {
  mark(ID, 40_000);
  const { endedAt: none, ...failed } = await exportWith([false]);
  assert.deepEqual(failed, { reads: 4, complete: false, reasons: ['watch_end_clock_unavailable'], history: 'unknown', after: null });
  assert.equal(none, null);
  const { endedAt, ...placed } = await exportWith([true]);
  assert.deepEqual(placed, { reads: 1, complete: true, reasons: [], history: 'no_known_gaps', after: 40 });
  // Later exports keep that time, whatever the clock then says or if it fails again.
  assert.equal((await exportWith([true], [ID], AHEAD + 700)).endedAt, endedAt);
  const again = await exportWith([false]);
  assert.deepEqual([again.endedAt, again.reasons], [endedAt, []]);
  assert.deepEqual(kinds(db), [['watch_end_placed', 1], ['watch_ended', 1]]);
}));

test('a second end_watch() does not move an end that was placed late', () => withSandbox(async ({ mark, exportWith }) => {
  mark(ID, 40_000);
  await exportWith([false]);
  mark(LATER, 45_000);
  assert.equal((await exportWith([true], [ID, LATER])).after, 40);
}));

test('a marker with an unknown id is never an end, with or without a clock', () => withSandbox(async ({ db, mark, exportWith }) => {
  mark(OTHER, 40_000);
  assert.deepEqual((await exportWith([false])).reasons, []);
  assert.equal((await exportWith([true])).endedAt, null);
  assert.ok(!kinds(db).some(([kind]) => kind === 'watch_ended'));
}));

test('without a watch end to place, an unreadable clock is not retried or reported', () => withSandbox(async ({ exportWith }) => {
  const { reads, reasons } = await exportWith([false], []);
  assert.deepEqual([reads, reasons], [1, []]);
}));

test('a retry without watchEndIds still retries the clock and places a saved watch end', () => withSandbox(async ({ mark, exportWith }) => {
  mark(ID, 40_000);
  const failed = await exportWith([false]);
  assert.deepEqual(failed.reasons, ['watch_end_clock_unavailable']);
  const stillFailed = await exportWith([false], []);
  assert.deepEqual([stillFailed.reads, stillFailed.reasons], [4, ['watch_end_clock_unavailable']]);
  const placed = await exportWith([false, true], []);
  assert.deepEqual([placed.reads, placed.complete, placed.reasons, placed.history, placed.after], [2, true, [], 'no_known_gaps', 40]);
}));
