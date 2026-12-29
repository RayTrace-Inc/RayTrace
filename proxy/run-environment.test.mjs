import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEvidenceStore } from './evidence-store.mjs';
import { runEnvironment } from './run-environment.mjs';
import { formatTraceJson } from '../src/export.mjs';
import { buildDatasetRecords } from '../src/dataset-export.mjs';

const FACTS = { sandbox_cpus: 2, sandbox_memory_mib: 2048, vm_cpus: 4, vm_memory_mib: 3912, architecture: 'arm64',
  runtime: 'gvisor', runtime_version: 'release-20260817.0', image_id: 'sha256:abc' };
const at = (recorded_at_ms, concurrent_sandboxes, more = {}) => ({ kind: 'sandbox_environment', recorded_at_ms, ...FACTS, concurrent_sandboxes,
  source_instance_id: 'boot', source_connection_id: 'c1', ...more });
const closed = (recorded_at_ms, source_connection_id = 'c1') => ({ kind: 'collector_disconnected', recorded_at_ms, source_instance_id: 'boot', source_connection_id });
const counts = (events, window) => { const found = runEnvironment(events, window); return found && [found.concurrent_sandboxes, found.max_concurrent_sandboxes]; };

test('a run has the environment in force when it began, and the most sandboxes beside it since', () => {
  const events = [at(300, 3), at(100, 1), at(400, 2), at(900, 9)];
  assert.deepEqual(runEnvironment(events, { since: 200, until: 500 }), { ...FACTS, concurrent_sandboxes: 1, max_concurrent_sandboxes: 3 });
  assert.deepEqual(counts(events, { since: 450, until: 500 }), [2, 2]);
  // Still running: everything since counts.
  assert.deepEqual(counts(events, { since: 200, until: NaN }), [1, 9]);
});

test('an earlier recording that had ended says nothing about a later run', () => {
  const vm = { vm_memory_mib: 7900, source_connection_id: 'c2' };
  assert.equal(runEnvironment([at(100, 1), closed(150)], { since: 200, until: 500 }), null);
  assert.equal(runEnvironment([at(100, 1), closed(150), at(210, 1, vm)], { since: 200, until: 500 }).vm_memory_mib, 7900);
  // Its close during the run changes nothing, nor does another connection's.
  assert.deepEqual(counts([at(100, 1), closed(300)], { since: 200, until: 500 }), [1, 1]);
  assert.deepEqual(counts([at(100, 1), closed(150, 'other')], { since: 200, until: 500 }), [1, 1]);
});

test('what was not recorded is null, never a guess', () => {
  assert.equal(runEnvironment([], { since: 1, until: 2 }), null);
  assert.equal(runEnvironment([at(undefined, 1)], { since: 1, until: 2 }), null);
  assert.equal(runEnvironment([at(1, 1)], { since: NaN }), null);
  assert.equal(runEnvironment([at(1, 1)], {}), null);
  assert.deepEqual(counts([at(100, 1), at(300, null)], { since: 200, until: 500 }), [1, null]);
  assert.equal(runEnvironment([at(100, 1, { sandbox_cpus: undefined })], { since: 200 }).sandbox_cpus, null);
});

test('it goes from the store into the exports', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'run-environment-'));
  const db = openEvidenceStore(join(dir, 'evidence.db'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const [mine, other] = ['a', 'b'].map((letter) => `rtp-${letter.repeat(32)}`);
  db.recordCaptureEvent({ containerId: 'box', projectId: mine, raw: { event_id: 1, ...at(100, 1) } });
  db.recordCaptureEvent({ containerId: 'box2', projectId: other, raw: { event_id: 2, ...at(100, 5) } });
  const environment = db.runEnvironment(mine, { since: 200, until: 300 });
  assert.deepEqual(environment, { ...FACTS, concurrent_sandboxes: 1, max_concurrent_sandboxes: 1 });
  assert.equal(db.runEnvironment(`rtp-${'c'.repeat(32)}`, { since: 200 }), null);
  assert.equal(db.runEnvironment('plain-session', { since: 200 }), undefined);

  const exported = (trace) => JSON.parse(formatTraceJson({ id: 'turn', ...trace })).trace;
  assert.deepEqual(exported({ environment }).environment, environment);
  assert.equal(exported({ environment: null }).environment, null);
  assert.ok(!('environment' in exported({})));
  const [record] = buildDatasetRecords({ id: 'turn', events: [], environment, callVerifications: [{ call_id: 'c', status: 'completed' }] });
  assert.deepEqual(record.environment, environment);
});
