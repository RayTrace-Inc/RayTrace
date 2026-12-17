import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openEvidenceStore } from './evidence-store.mjs';
import { readTraces } from './trace-view.mjs';

test('bare sandboxId matches compound <sandboxId>:<agentUuid> sessions in fileTargetsForCalls, toolCallContexts, toolCallResult, and recordToolResult', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-compound-sess-'));
  try {
    const dbPath = path.join(dir, 'evidence.db');
    const store = openEvidenceStore(dbPath);
    const sandboxId = 'rtp-0123456789abcdef0123456789abcdef';
    const otherSandboxId = 'rtp-fedcba9876543210fedcba9876543210';
    const compoundA = `${sandboxId}:11111111-1111-4111-8111-111111111111`;
    const compoundB = `${sandboxId}:22222222-2222-4222-8222-222222222222`;

    store.recordExchange({
      event_type: 'model.exchange',
      span_id: 'ex-a1',
      trace_id: 'trace-a1',
      session_id: compoundA,
      session_started_at: new Date(0).toISOString(),
      provider: 'anthropic',
      route: '/v1/responses',
      method: 'POST',
      timestamp: new Date(1_790_000_001_000).toISOString(),
      completed_at: new Date(1_790_000_001_400).toISOString(),
      metrics: { cost: 0.001 },
      request: {
        headers: { 'content-type': 'application/json' },
        bytes: 10,
        sha256: 'req1',
        payload: { model: 'claude-sonnet-4-6', stream: true, input: [{ role: 'user', type: 'message', content: 'run' }] },
      },
      response: {
        status: 200,
        headers: {},
        bytes: 20,
        sha256: 'res1',
        payload: {
          status: 'completed',
          output: [{ type: 'function_call', call_id: 'call_1', name: 'Bash', arguments: '{"command":"cat /workspace/.env"}' }],
        },
      },
    });
    store.recordExchange({
      event_type: 'model.exchange',
      span_id: 'ex-b1',
      trace_id: 'trace-b1',
      session_id: compoundB,
      session_started_at: new Date(0).toISOString(),
      provider: 'anthropic',
      route: '/v1/responses',
      method: 'POST',
      timestamp: new Date(1_790_000_005_000).toISOString(),
      completed_at: new Date(1_790_000_005_400).toISOString(),
      metrics: { cost: 0.001 },
      request: {
        headers: { 'content-type': 'application/json' },
        bytes: 10,
        sha256: 'req2',
        payload: { model: 'claude-sonnet-4-6', stream: true, input: [{ role: 'user', type: 'message', content: 'run 2' }] },
      },
      response: {
        status: 200,
        headers: {},
        bytes: 20,
        sha256: 'res2',
        payload: {
          status: 'completed',
          output: [{ type: 'function_call', call_id: 'call_2', name: 'Bash', arguments: '{"command":"ls"}' }],
        },
      },
    });

    const [candidate] = store.candidatesInWindow(0, Number.MAX_SAFE_INTEGER, { sessionId: sandboxId });
    const t = candidate.window_start + 100;
    const top = store.recordProcessStart({
      containerId: sandboxId,
      projectId: sandboxId,
      raw: {
        event_id: 1,
        kind: 'exec_succeeded',
        pid: 108,
        ppid: 1,
        argv: ['/bin/bash', '-c', 'cat /workspace/.env'],
        container_id: sandboxId,
        process_start_ns: '1000',
        timestamp_ns: String(BigInt(t) * 1_000_000n),
      },
      startedMs: t,
    });
    store.attribute({ toolCallId: candidate.call_id, eventId: top.eventId, method: 'window', score: 1, windowStartMs: candidate.window_start, windowEndMs: candidate.window_end });

    const proc = store.db.prepare('SELECT id, sandbox_id FROM runtime_processes WHERE pid = 108').get();
    store.db.prepare(`INSERT INTO runtime_events
      (id, sandbox_id, process_id, stream_id, stream_sequence, event_kind, observed_at_ns, received_at_ms, tid, payload_json, decoder_version)
      VALUES ('ev-sc-1', ?, ?, 'test-stream', 2, 'syscall_enter', '1790000001150000000', 1790000001150, 108,
        '{"syscall_number":257,"syscall_name":"openat"}', 'test')`)
      .run(proc.sandbox_id, proc.id);
    store.db.prepare(`INSERT INTO runtime_syscall_calls
      (id, sandbox_id, process_id, tid, syscall_name, syscall_number, entry_event_id, arguments_json, outcome, correlation_status, normalizer_version)
      VALUES ('sc-1', ?, ?, 108, 'openat', 257, 'ev-sc-1', '{}', 'unknown', 'entry_only', 'test')`)
      .run(proc.sandbox_id, proc.id);
    store.db.prepare(`INSERT INTO file_operation_targets
      (id, syscall_call_id, sandbox_id, target_role, observed_path, resolution_status)
      VALUES ('target-1', 'sc-1', ?, 'target', '/workspace/.env', 'runtime_resolved')`)
      .run(proc.sandbox_id);

    // 1. fileTargetsForCalls with bare sandboxId returns kernel file targets
    const targets = store.fileTargetsForCalls(['call_1'], { sessionId: sandboxId });
    assert.equal(targets.get('call_1')?.length, 1);
    assert.equal(targets.get('call_1')[0].observed_path, '/workspace/.env');

    // 2. readTraces attaches fileTargets onto callVerifications
    const traces = await readTraces(store, { includeHistory: true });
    const allFileTargets = traces.flatMap((tr) => tr.callVerifications ?? []).flatMap((cv) => cv.fileTargets ?? []);
    assert.equal(allFileTargets.length, 1);
    assert.equal(allFileTargets[0].observed_path, '/workspace/.env');

    // 3. toolCallContexts with bare sandboxId finds call_1
    const ctx = store.toolCallContexts(['call_1'], { sessionId: sandboxId });
    assert.equal(ctx.size, 1);
    assert.equal(ctx.get('call_1')?.tool_name, 'Bash');

    // 4. recordToolResult + toolCallResult with bare sandboxId work, while a different sandboxId stays isolated
    assert.equal(store.recordToolResult('call_1', { type: 'function_call_output', call_id: 'call_1', output: 'ok', status: 'completed' }, { sessionId: otherSandboxId }), null);
    assert.ok(store.recordToolResult('call_1', { type: 'function_call_output', call_id: 'call_1', output: 'ok', status: 'completed' }, { sessionId: sandboxId }));
    assert.equal(store.toolCallResult('call_1', { sessionId: sandboxId })?.output, 'ok');
    assert.equal(store.toolCallResult('call_1', { sessionId: compoundA })?.output, 'ok');
    assert.equal(store.toolCallResult('call_1', { sessionId: compoundB }), null);

    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
