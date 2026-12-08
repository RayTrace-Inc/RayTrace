import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { DATASET_SCHEMA_VERSION, buildDatasetRecords, exportDatasetCommand } from '../src/dataset-export.mjs';

test('real SQLite evidence store -> readTraces -> exportDatasetCommand populates processes, file-tool succeeded, and redacts secrets', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-ds-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'evidence.db');
  const secret = 'ghp_' + 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8';

  const store = openEvidenceStore(dbPath);
  const ts = Date.now();
  store.recordExchange({
    event_type: 'model.exchange',
    span_id: 'ex_1',
    trace_id: 'turn_real_1',
    session_id: 'sess_1',
    session_started_at: new Date(ts - 1000).toISOString(),
    provider: 'anthropic',
    route: '/v1/messages',
    method: 'POST',
    timestamp: new Date(ts).toISOString(),
    completed_at: new Date(ts + 500).toISOString(),
    metrics: { cost: null, input_tokens: 10, output_tokens: 20 },
    request: { headers: {}, bytes: 50, sha256: 'r1', payload: { model: 'claude-sonnet-4', input: [{ role: 'user', type: 'message', content: 'run' }] } },
    response: {
      status: 200, headers: {}, bytes: 100, sha256: 's1',
      payload: {
        output: [
          { type: 'function_call', call_id: 'c_cmd', name: 'Bash', arguments: JSON.stringify({ command: `echo ${secret}` }) },
          { type: 'function_call', call_id: 'c_file', name: 'Write', arguments: JSON.stringify({ file_path: 'a.txt' }) },
        ],
      },
    },
  });
  const started = store.recordProcessStart({
    containerId: 'sess_1',
    projectId: 'sess_1',
    startedMs: ts,
    raw: { event_id: 1, kind: 'exec_succeeded', pid: 101, process_start_ns: '1000', timestamp_ns: '1000', argv: ['bash', '-c', 'npm test'] },
  });
  store.recordProcessExit({
    containerId: 'sess_1',
    projectId: 'sess_1',
    endedMs: ts + 100,
    exit_code: 0,
    raw: { event_id: 2, kind: 'process_exit', pid: 101, process_start_ns: '1000', timestamp_ns: '2000', exit_code: 0 },
  });
  const calls = store.db.prepare('SELECT id, external_call_id FROM agent_tool_calls WHERE exchange_id = ?').all('ex_1');
  const cmdCall = calls.find((c) => c.external_call_id === 'c_cmd');
  const fileCall = calls.find((c) => c.external_call_id === 'c_file');
  store.attribute({ toolCallId: cmdCall.id, eventId: started.eventId, method: 'marker', confidence: 'exact', score: 1.0, windowStartMs: ts, windowEndMs: ts + 500 });
  store.attribute({ toolCallId: fileCall.id, eventId: started.eventId, method: 'file_fact', confidence: 'exact', score: 1.0, windowStartMs: ts, windowEndMs: ts + 500 });
  store.close();

  const outPath = join(dir, 'out.jsonl');
  const content = await exportDatasetCommand({ output: outPath }, { dbPath, env: {} });
  const records = readFileSync(outPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(records.length, 2);
  assert.equal(content.includes(secret), false);
  assert.equal(records[0].schema_version, DATASET_SCHEMA_VERSION);
  assert.equal(records[0].observed.processes[0].command, 'bash -c npm test');
  assert.equal(records[0].labels.succeeded, true);
  assert.equal(records[1].labels.executed, true);
  assert.equal(records[1].labels.succeeded, true);
});

test('buildDatasetRecords scopes arguments by (exchange_id, call_id), matches claims, and filters --since/--provider', async () => {
  const trace = {
    id: 'turn_1', startedAt: '2026-12-05T10:00:00.000Z', provider: 'anthropic', model: 'claude-sonnet-4',
    claimFlags: [{ exchange_id: 'ex_1', summary: 'Claimed build succeeded' }],
    events: [
      { exchange_id: 'ex_1', output_index: 0, title: 'Tool call: Bash', raw: JSON.stringify({ call_id: 'shared', arguments: '{"command":"npm test"}' }) },
      { exchange_id: 'ex_2', output_index: 0, title: 'Tool call: Bash', raw: JSON.stringify({ call_id: 'shared', arguments: '{"command":"npm run lint"}' }) },
    ],
    callVerifications: [
      { call_id: 'shared', exchange_id: 'ex_1', output_index: 0, name: 'Bash', kind: 'command', status: 'failed', exit_code: 1, argv: ['npm', 'test'], descendants: [{ argv: ['node', '--test'], status: 'failed' }] },
      { call_id: 'shared', exchange_id: 'ex_2', name: 'Read', kind: 'file', status: 'in_agent', exit_code: null },
    ],
  };
  const [first, second] = buildDatasetRecords(trace);
  assert.deepEqual(first.call.arguments, { command: 'npm test' });
  assert.equal(first.observed.processes.length, 2);
  assert.equal(first.labels.claimed_without_happening, true);
  assert.equal(second.output_index, null);
  assert.equal(second.labels.succeeded, null);

  const written = [];
  await exportDatasetCommand({ since: '2026-12-01', provider: 'Anthropic' }, { traces: [trace], env: {}, stdout: { write: (s) => written.push(s) } });
  assert.equal(written.join('').trim().split('\n').length, 2);
});
