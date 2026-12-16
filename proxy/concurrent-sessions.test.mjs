import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openEvidenceStore } from './evidence-store.mjs';
import { formatSandboxSessionId, parseSandboxSessionId, sandboxIdFromSession, matchesSandboxSession, belongsToAnySandbox } from './sandbox-session.mjs';
import { keepOnlySandbox, sandboxStats } from '../src/upload.mjs';

function seedMultiAgentStore(dbPath) {
  const store = openEvidenceStore(dbPath);
  const sandboxA = 'rtp-' + 'a'.repeat(32);
  const sandboxB = 'rtp-' + 'b'.repeat(32);
  const uuidA1 = '11111111-1111-4111-8111-111111111111';
  const uuidA2 = '22222222-2222-4222-8222-222222222222';
  const uuidB1 = '33333333-3333-4333-8333-333333333333';
  const sessA1 = formatSandboxSessionId(sandboxA, uuidA1);
  const sessA2 = formatSandboxSessionId(sandboxA, uuidA2);
  const sessB1 = formatSandboxSessionId(sandboxB, uuidB1);
  const t0 = Date.now() - 5000;

  for (const [sid, spanId, callId, prompt] of [
    [sessA1, 'sp-a1', 'toolu_a1', 'task from agent A1'],
    [sessA2, 'sp-a2', 'toolu_a2', 'task from agent A2'],
    [sessB1, 'sp-b1', 'toolu_b1', 'task from agent B1'],
  ]) {
    store.recordExchange({
      event_type: 'model.exchange',
      session_id: sid,
      session_started_at: new Date(t0).toISOString(),
      trace_id: `tr-${spanId}`,
      span_id: spanId,
      timestamp: new Date(t0).toISOString(),
      completed_at: new Date(t0 + 200).toISOString(),
      provider: 'claude-code',
      route: '/claude-code/v1/messages',
      method: 'POST',
      request: { payload: { model: 'claude-sonnet', input: [{ role: 'user', content: prompt }] } },
      response: { status: 200, payload: { status: 'completed', output: [{ type: 'function_call', call_id: callId, name: 'Bash', arguments: JSON.stringify({ command: 'echo hi' }) }] } },
    });
  }

  // Record workspace snapshots under bare sandbox id + agent uuid (as raytace-proxy.mjs does)
  store.recordSnapshot({
    sessionId: sandboxA,
    agentSessionId: uuidA1,
    snapshot: { taken_on: 'tool', call_id: 'toolu_a1', commit: 'sha-a1', parent: 'sha-0', changed: true, taken_at: new Date(t0 + 100).toISOString(), changes: [{ path: 'a1.txt' }] },
  });
  store.recordSnapshot({
    sessionId: sandboxA,
    agentSessionId: uuidA2,
    snapshot: { taken_on: 'tool', call_id: 'toolu_a2', commit: 'sha-a2', parent: 'sha-a1', changed: true, taken_at: new Date(t0 + 150).toISOString(), changes: [{ path: 'a2.txt' }] },
  });
  store.recordSnapshot({
    sessionId: sandboxB,
    agentSessionId: uuidB1,
    snapshot: { taken_on: 'tool', call_id: 'toolu_b1', commit: 'sha-b1', parent: 'sha-0', changed: true, taken_at: new Date(t0 + 160).toISOString(), changes: [{ path: 'b1.txt' }] },
  });

  // Record runtime capture progress for both sandboxes
  const streamA = { id: 'boot-a', collector_id: 'col-a', started_ms: 100, heartbeat_ms: 1050, ended_ms: null, clock_measured: true };
  const streamB = { id: 'boot-b', collector_id: 'col-b', started_ms: 100, heartbeat_ms: 1050, ended_ms: null, clock_measured: true };
  store.saveCaptureProgress({
    containerId: 'c'.repeat(64),
    projectId: sandboxA,
    sourceId: 'boot-a',
    cursor: 10,
    coverage: { source_instance_id: 'col-a', checked_at_ms: 1050, latest: 10, forwarded_through_ms: 1000, streams: [streamA] },
  });
  store.saveCaptureProgress({
    containerId: 'd'.repeat(64),
    projectId: sandboxB,
    sourceId: 'boot-b',
    cursor: 10,
    coverage: { source_instance_id: 'col-b', checked_at_ms: 1050, latest: 10, forwarded_through_ms: 1000, streams: [streamB] },
  });

  return { store, sandboxA, sandboxB, uuidA1, uuidA2, uuidB1, sessA1, sessA2, sessB1, t0 };
}

test('sandbox-session identity helpers parse and match bare and compound IDs cleanly', () => {
  const sb = 'rtp-' + 'a'.repeat(32);
  const uuid = '11111111-1111-4111-8111-111111111111';
  const compound = formatSandboxSessionId(sb, uuid);
  assert.equal(compound, `${sb}:${uuid}`);
  assert.deepEqual(parseSandboxSessionId(compound), { sandboxId: sb, agentSessionId: uuid });
  assert.deepEqual(parseSandboxSessionId(sb), { sandboxId: sb, agentSessionId: null });
  assert.equal(sandboxIdFromSession('host-session'), null);
  assert.equal(matchesSandboxSession(compound, sb), true);
  assert.equal(matchesSandboxSession(compound, 'rtp-' + 'b'.repeat(32)), false);
  assert.equal(belongsToAnySandbox(compound, [sb]), true);
});

test('multi-agent compound sessions join sandbox markers, captureHealth, and snapshots', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-f2-join-'));
  const dbPath = join(dir, 'evidence.db');
  const { store, sandboxA, uuidA1, sessA1, sessA2, t0 } = seedMultiAgentStore(dbPath);
  try {
    // Markers & causal window candidates
    const candidates = store.markerCandidates({ sessionId: sandboxA, includeRoots: true });
    assert.deepEqual(candidates.map((c) => c.external_call_id).sort(), ['toolu_a1', 'toolu_a2']);
    const windowed = store.candidatesInWindow(t0 - 1000, t0 + 1000, { sessionId: sandboxA });
    assert.deepEqual(windowed.map((c) => c.external_call_id).sort(), ['toolu_a1', 'toolu_a2']);

    // Capture health resolves for both bare sandbox ID and compound agent session ID
    assert.equal(store.captureHealth(sandboxA, { since: 200, until: 800, now: 1100 }).history, 'no_known_gaps');
    assert.equal(store.captureHealth(sessA1, { since: 200, until: 800, now: 1100 }).history, 'no_known_gaps');
    assert.equal(store.captureHealth(sessA2, { since: 200, until: 800, now: 1100 }).live, 'reporting');

    // Snapshot queries resolve for compound session IDs and stay isolated between agents
    const snapA1 = store.snapshotsForCalls(['toolu_a1', 'toolu_a2'], { sessionId: sessA1 });
    assert.deepEqual([...snapA1.keys()], ['toolu_a1']);
    const agentSnaps = store.snapshotsForAgentSession({ sessionId: sessA1, agentSessionId: uuidA1 });
    assert.equal(agentSnaps.length, 1);
    assert.equal(agentSnaps[0].call_id, 'toolu_a1');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deleting a sandbox via forgetSessions removes all its compound agent sessions while preserving unrelated sandboxes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-f2-del-'));
  const dbPath = join(dir, 'evidence.db');
  const { store, sandboxA, sandboxB, sessB1 } = seedMultiAgentStore(dbPath);
  try {
    const removed = store.forgetSessions([sandboxA]);
    assert.equal(removed, 2, 'both concurrent Claude sessions in sandboxA must be removed');
    const remaining = store.db.prepare('SELECT external_session_id FROM agent_sessions ORDER BY external_session_id')
      .all().map((r) => r.external_session_id);
    assert.deepEqual(remaining, [sessB1]);
    const remainingBoxes = store.db.prepare('SELECT project_id FROM runtime_sandboxes').all().map((r) => r.project_id);
    assert.deepEqual(remainingBoxes, [sandboxB]);
    const remainingSnaps = store.db.prepare('SELECT session_id FROM workspace_snapshots').all().map((r) => r.session_id);
    assert.deepEqual(remainingSnaps, [sandboxB]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preparing a selected sandbox for upload retains all its compound agent sessions and excludes unrelated sandboxes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-f2-upload-'));
  const dbPath = join(dir, 'evidence.db');
  const uploadCopy = join(dir, 'upload.db');
  const { store, sandboxA, sessA1, sessA2 } = seedMultiAgentStore(dbPath);
  store.close();
  try {
    copyFileSync(dbPath, uploadCopy);
    keepOnlySandbox(uploadCopy, [sandboxA]);

    const db = new DatabaseSync(uploadCopy, { readOnly: true });
    try {
      const keptSessions = db.prepare('SELECT external_session_id FROM agent_sessions ORDER BY external_session_id')
        .all().map((r) => r.external_session_id);
      assert.deepEqual(keptSessions, [sessA1, sessA2].sort());
      const keptBoxes = db.prepare('SELECT project_id FROM runtime_sandboxes').all().map((r) => r.project_id);
      assert.deepEqual(keptBoxes, [sandboxA]);
      const keptSnaps = db.prepare('SELECT session_id FROM workspace_snapshots').all().map((r) => r.session_id);
      assert.deepEqual(keptSnaps, [sandboxA, sandboxA]);
    } finally {
      db.close();
    }

    const stats = sandboxStats(uploadCopy, sandboxA);
    assert.equal(stats.exchanges, 2);
    assert.equal(stats.turns, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
