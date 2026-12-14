import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openEvidenceStore } from './evidence-store.mjs';

test('an unforwarded overlapping collector prevents a clean history verdict', t => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-health-overlap-'));
  const db = openEvidenceStore(join(dir, 'evidence.db'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const session = 'rtp-' + 'a'.repeat(32), box = 'box';
  const full = { id: 'a', collector_id: 'first', started_ms: 100, heartbeat_ms: 1000, ended_ms: null, clock_measured: true };
  const partial = { id: 'b', collector_id: 'second', started_ms: 500, heartbeat_ms: 1000, ended_ms: null, clock_measured: true };
  db.saveCaptureProgress({ containerId: box, projectId: session, sourceId: 'first', cursor: 1, coverage: { source_instance_id: 'first', checked_at_ms: 1000, forwarded_through_ms: 1000, streams: [full] } });
  db.saveCaptureProgress({ containerId: box, projectId: session, sourceId: 'second', cursor: 0, coverage: { source_instance_id: 'second', checked_at_ms: 1000, forwarded_through_ms: 400, streams: [partial] } });
  assert.equal(db.captureHealth(session, { since: 200, until: 800, now: 1100 }).history, 'unknown');
  db.saveCaptureProgress({ containerId: box, projectId: session, sourceId: 'second', cursor: 2, coverage: { source_instance_id: 'second', checked_at_ms: 1200, forwarded_through_ms: 1000, streams: [partial] } });
  assert.equal(db.captureHealth(session, { since: 200, until: 800, now: 1200 }).history, 'no_known_gaps');
});
