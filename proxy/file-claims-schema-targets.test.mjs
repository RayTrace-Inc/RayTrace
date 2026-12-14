import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkFileClaims } from './file-claims.mjs';
import { openEvidenceStore } from './evidence-store.mjs';
import { readTraces } from './trace-view.mjs';

test('checkFileClaims accepts DB schema target_role values for write syscalls and rejects deletes/reads/sources', () => {
  assert.deepEqual(
    checkFileClaims('Updated `src/app.js` and `src/moved.js`.', [
      { changes: [{ path: 'src/other.js' }] },
      [
        { target_role: 'target', observed_path: 'src/app.js', supplied_path: 'src/app.js', syscall_name: 'openat', outcome: 'succeeded' },
        { target_role: 'source', observed_path: 'src/old.js', supplied_path: 'src/old.js', syscall_name: 'renameat2', outcome: 'succeeded' },
        { target_role: 'destination', observed_path: 'src/moved.js', supplied_path: 'src/moved.js', syscall_name: 'renameat2', outcome: 'succeeded' },
      ],
    ]),
    [],
  );

  // unlinkat/stat/source must NOT corroborate an edit claim
  const uncorroborated = checkFileClaims('Updated `src/deleted.js` and `src/old.js`.', [
    { changes: [{ path: 'src/other.js' }] },
    [
      { target_role: 'target', observed_path: 'src/deleted.js', supplied_path: 'src/deleted.js', syscall_name: 'unlinkat', outcome: 'succeeded' },
      { target_role: 'source', observed_path: 'src/old.js', supplied_path: 'src/old.js', syscall_name: 'renameat2', outcome: 'succeeded' },
    ],
  ]);
  assert.deepEqual(uncorroborated.map((c) => c.path), ['src/deleted.js', 'src/old.js']);
});

test('readTraces corroborates file claims from persisted file_operation_targets rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-file-claims-db-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  try {
    const ts = Date.parse('2026-12-14T10:00:00.000Z');
    store.recordExchange({
      event_type: 'model.exchange',
      span_id: 'ex-fc-1',
      trace_id: 'turn-fc-1',
      session_id: 'sess-fc-1',
      session_started_at: new Date(ts).toISOString(),
      provider: 'openai',
      route: '/v1/responses',
      method: 'POST',
      timestamp: new Date(ts).toISOString(),
      completed_at: new Date(ts + 500).toISOString(),
      request: { headers: {}, bytes: 10, sha256: 'r1', payload: { model: 'gpt-5', input: [{ role: 'user', content: 'edit app.js' }] } },
      response: {
        status: 200,
        headers: {},
        bytes: 20,
        sha256: 's1',
        payload: {
          output: [
            { type: 'function_call', call_id: 'call-fc-1', name: 'Bash', arguments: JSON.stringify({ command: 'node patch.mjs' }) },
            { type: 'message', role: 'assistant', content: 'Updated `src/app.js`.' },
          ],
        },
      },
    });
    const [callRow] = store.db.prepare('SELECT id FROM agent_tool_calls').all();
    const proc = store.recordProcessStart({
      containerId: 'box-fc',
      projectId: 'sess-fc-1',
      raw: { event_id: 1, kind: 'exec_succeeded', pid: 6161, ppid: 1, argv: ['node', 'patch.mjs'], container_id: 'box-fc', process_start_ns: '3000', timestamp_ns: String(BigInt(ts + 10) * 1_000_000n) },
      startedMs: ts + 10,
    });
    store.recordProcessExit({
      containerId: 'box-fc',
      raw: { event_id: 2, kind: 'process_exit', pid: 6161, container_id: 'box-fc', process_start_ns: '3000', exit_code: 0, timestamp_ns: String(BigInt(ts + 200) * 1_000_000n) },
      endedMs: ts + 200,
      exit_code: 0,
    });
    store.attribute({ toolCallId: callRow.id, eventId: proc.eventId, method: 'marker', confidence: 'exact', score: 1 });
    store.recordSnapshot({
      sessionId: 'sess-fc-1',
      snapshot: {
        taken_on: 'call',
        call_id: 'call-fc-1',
        commit: 'abc123',
        taken_at: new Date(ts + 250).toISOString(),
        changed: true,
        changes: [{ path: 'src/other.js', status: 'M', added: 1, removed: 0 }],
      },
    });
    const procRow = store.db.prepare('SELECT process_id FROM runtime_events WHERE id = ?').get(proc.eventId);
    store.db.prepare(
      `INSERT INTO runtime_events (id, sandbox_id, process_id, stream_id, stream_sequence, event_kind, observed_at_ns, received_at_ms, payload_json, decoder_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('sc-fc-1-exit', 'box-fc', procRow.process_id, 'stream-1', 99, 'syscall_exit', String(BigInt(ts + 150) * 1_000_000n), ts + 150, JSON.stringify({ return_value: '0', errno: 0 }), 'test');
    store.db.prepare(
      `INSERT INTO runtime_syscall_calls (id, sandbox_id, process_id, syscall_number, syscall_name, arguments_json, exit_event_id, return_value, errno, outcome, correlation_status, normalizer_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('sc-fc-1', 'box-fc', procRow.process_id, 257, 'openat', '{"pathname":"src/app.js"}', 'sc-fc-1-exit', '0', 0, 'succeeded', 'exit_only', 'test');
    store.db.prepare(
      `INSERT INTO file_operation_targets (id, sandbox_id, syscall_call_id, target_role, supplied_path, observed_path, resolution_status) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('ft-fc-1', 'box-fc', 'sc-fc-1', 'target', 'src/app.js', 'src/app.js', 'runtime_resolved');

    const traces = await readTraces(store, { includeHistory: true, evidence: true });
    assert.equal(traces.length, 1);
    const answer = traces[0].events.find((e) => e.title === 'Model answer');
    assert.deepEqual(answer?.fileClaims ?? [], []);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
