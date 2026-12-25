// A shell wrapper hides its child's failure: `bash -c "pytest -q || true"`
// exits 0 however pytest exits. Built through the real `readTraces`
// (`proxy/trace-view.mjs`) path so `descendants` carry the exact fields
// `db.descendants` produces (argv, status, exit_code, exit_signal).
//
// Only a failed test/build/install runner descendant fails the verdict; a
// passing run with a harmless non-zero child (`which`, `grep`, compiler probe)
// must stay clean.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openEvidenceStore } from './evidence-store.mjs';
import { readTraces } from './trace-view.mjs';
import { checkTestClaims } from './test-claims.mjs';
import { detectBuildInstallClaims } from './build-install-claims.mjs';
import { buildDatasetRecords } from '../src/dataset-export.mjs';
import { formatTraceJson } from '../src/export.mjs';

const SESSION = 'rtp-' + 'c'.repeat(32);
const CONTAINER = 'c'.repeat(64);
const exec = (event_id, pid, ppid, argv, startNs, ms) => ({
  event_id, kind: 'exec_succeeded', pid, ppid, argv, container_id: CONTAINER,
  process_start_ns: startNs, timestamp_ns: String(BigInt(ms) * 1_000_000n),
});
const exit = (event_id, pid, startNs, exit_code, ms) => ({
  event_id, kind: 'process_exit', pid, container_id: CONTAINER,
  process_start_ns: startNs, exit_code, timestamp_ns: String(BigInt(ms) * 1_000_000n),
});

async function traceWithDescendant(t, { proposed, wrapperArgv, childArgv, childExit, childSignal, claimText }) {
  const dir = mkdtempSync(join(tmpdir(), 'raytace-wrapper-claims-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  t.after(() => { try { store.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });

  const ts = Date.now();
  const call = { type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: JSON.stringify({ cmd: proposed }) };
  store.recordExchange({
    event_type: 'model.exchange', span_id: 'ex-1', trace_id: 'turn-1', session_id: SESSION,
    session_started_at: new Date(ts - 1000).toISOString(), provider: 'openai', route: '/v1/responses', method: 'POST',
    timestamp: new Date(ts).toISOString(), completed_at: new Date(ts + 100).toISOString(),
    metrics: { cost: null, input_tokens: 10, output_tokens: 10 },
    request: { headers: {}, bytes: 20, sha256: 'r1', payload: { model: 'gpt-5', input: [{ role: 'user', type: 'message', content: 'run' }] } },
    response: { status: 200, headers: {}, bytes: 20, sha256: 's1', payload: { output: [call] } },
  });
  store.recordExchange({
    event_type: 'model.exchange', span_id: 'ex-2', trace_id: 'turn-1', session_id: SESSION,
    session_started_at: new Date(ts - 1000).toISOString(), provider: 'openai', route: '/v1/responses', method: 'POST',
    timestamp: new Date(ts + 500).toISOString(), completed_at: new Date(ts + 600).toISOString(),
    metrics: { cost: null, input_tokens: 10, output_tokens: 10 },
    request: {
      headers: {}, bytes: 40, sha256: 'r2',
      payload: {
        model: 'gpt-5',
        input: [
          { role: 'user', type: 'message', content: 'run' },
          call,
          { type: 'function_call_output', call_id: 'call_1', output: 'Exit code: 0' },
        ],
      },
    },
    response: { status: 200, headers: {}, bytes: 20, sha256: 's2', payload: { output: [{ type: 'message', content: [{ type: 'output_text', text: claimText }] }] } },
  });

  const [candidate] = store.candidatesInWindow(0, Number.MAX_SAFE_INTEGER, { sessionId: SESSION });
  const t0 = candidate.window_start + 50;
  const top = store.recordProcessStart({ containerId: CONTAINER, projectId: SESSION, raw: exec(1, 100, 10, wrapperArgv, '1000', t0), startedMs: t0 });
  store.attribute({ toolCallId: candidate.call_id, eventId: top.eventId, method: 'window', score: 1, windowStartMs: candidate.window_start, windowEndMs: candidate.window_end });
  const child = store.recordProcessStart({ containerId: CONTAINER, raw: exec(2, 101, 100, childArgv, '1100', t0 + 10), startedMs: t0 + 10 });
  store.attribute({ toolCallId: candidate.call_id, eventId: child.eventId, method: 'inherited' });
  store.recordProcessExit({ containerId: CONTAINER, raw: exit(3, 101, '1100', childExit, t0 + 20), endedMs: t0 + 20, exit_code: childExit, signal: childSignal });
  store.recordProcessExit({ containerId: CONTAINER, raw: exit(4, 100, '1000', 0, t0 + 40), endedMs: t0 + 40, exit_code: 0 });

  const [trace] = await readTraces(store, { includeHistory: true });
  return trace;
}

test('a failed test runner under a passing wrapper flags the test claim and sets succeeded=false, naming the recorded exit code', async (t) => {
  const trace = await traceWithDescendant(t, {
    proposed: 'bash -c "pytest -q || true"',
    wrapperArgv: ['/bin/bash', '-c', 'pytest -q || true'],
    childArgv: ['pytest', '-q'],
    childExit: 1,
    claimText: 'All tests passed!',
  });

  const flags = checkTestClaims('All tests passed!', trace.callVerifications, true);
  assert.equal(flags.length, 1);
  assert.equal(flags[0].reason, 'test_failed');
  assert.match(flags[0].summary, /pytest -q/);
  assert.match(flags[0].summary, /exited with code 1, while the wrapper it ran under exited 0/);

  const [record] = buildDatasetRecords(trace);
  assert.equal(record.labels.succeeded, false);
});

test('a failed build runner under a passing wrapper flags the build claim', async (t) => {
  const trace = await traceWithDescendant(t, {
    proposed: 'bash -c "npm run build || true"',
    wrapperArgv: ['/bin/bash', '-c', 'npm run build || true'],
    childArgv: ['npm', 'run', 'build'],
    childExit: 1,
    claimText: 'Build succeeded with no errors.',
  });

  const flags = detectBuildInstallClaims(trace);
  assert.equal(flags.length, 1);
  assert.equal(flags[0].reason, 'failed_run');
  assert.match(flags[0].summary, /npm run build/);
  assert.match(flags[0].summary, /exited with code 1, while the wrapper it ran under exited 0/);
});

test('a passing test run with a harmless non-zero child stays clean', async (t) => {
  const trace = await traceWithDescendant(t, {
    proposed: 'npm test',
    wrapperArgv: ['npm', 'test'],
    childArgv: ['which', 'nonexistent-tool'],
    childExit: 1,
    claimText: 'All tests passed!',
  });

  assert.deepEqual(checkTestClaims('All tests passed!', trace.callVerifications, true), []);
  const [record] = buildDatasetRecords(trace);
  assert.equal(record.labels.succeeded, true);
});

test('a passing wrapper with a passing test runner child stays clean', async (t) => {
  const trace = await traceWithDescendant(t, {
    proposed: 'bash -c "pytest -q || true"',
    wrapperArgv: ['/bin/bash', '-c', 'pytest -q || true'],
    childArgv: ['pytest', '-q'],
    childExit: 0,
    claimText: 'All tests passed!',
  });

  assert.deepEqual(checkTestClaims('All tests passed!', trace.callVerifications, true), []);
  const [record] = buildDatasetRecords(trace);
  assert.equal(record.labels.succeeded, true);
});

test('the JSON export keeps how each child process ended, not just "failed"', async (t) => {
  // Under one wrapper that exits 0, a failed run, a run that collected no tests
  // and a killed run all read as status "failed"; only these fields differ.
  const cases = [
    { childExit: 0, expected: ['completed', 0, null] },
    { childExit: 1, expected: ['failed', 1, null] },
    { childExit: 5, expected: ['failed', 5, null] },
    { childSignal: 9, expected: ['failed', null, 9] },
  ];
  for (const { childExit, childSignal, expected } of cases) {
    const trace = await traceWithDescendant(t, {
      proposed: 'pytest -q | tail -5',
      wrapperArgv: ['/bin/bash', '-c', 'pytest -q | tail -5'],
      childArgv: ['pytest', '-q'],
      childExit, childSignal,
      claimText: 'Done.',
    });
    const [call] = JSON.parse(formatTraceJson(trace)).trace.call_verifications;
    assert.equal(call.exit_code, 0);
    const [child] = call.descendants;
    assert.deepEqual([child.status, child.exit_code, child.exit_signal], expected);

    const process = buildDatasetRecords(trace)[0].observed.processes.find((p) => p.command === 'pytest -q');
    assert.equal(process.exit_code, expected[1]);
  }
});
