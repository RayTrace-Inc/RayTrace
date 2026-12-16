import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { matchBatch, matchExecutionToCall } from './execution-correlation.mjs';
import { processEvents, SandboxTracker } from './gvisor-forwarder.mjs';

function makeCalls(count, command = 'python3 -B reconcile_barrier.py', ts = 10_000) {
  return Array.from({ length: count }, (_, i) => ({
    call_id: `call_${i + 1}`,
    timestamp: ts,
    window_start: ts,
    window_end: null,
    args: { command },
  }));
}

function makeExecs(count, command = 'python3 -B reconcile_barrier.py', ts = 10_100) {
  return Array.from({ length: count }, (_, i) => ({
    id: `exec_${i + 1}`,
    command,
    timestamp: ts,
    margin: 2000,
  }));
}

test('ambiguity matrix: withholds ownership across symmetric and asymmetric identical call/process ties', () => {
  const cases = [
    [1, 1, 1],
    [1, 2, 0],
    [1, 3, 0],
    [2, 1, 0],
    [2, 2, 0],
    [2, 3, 0],
    [3, 3, 0],
  ];
  for (const [nCalls, nExecs, expected] of cases) {
    const calls = makeCalls(nCalls);
    const execs = makeExecs(nExecs);
    const matched = matchBatch(execs, calls);
    assert.equal(
      matched.size,
      expected,
      `expected ${expected} assignment(s) for ${nCalls} identical call(s) x ${nExecs} identical process(es), got ${matched.size}`,
    );
  }
  assert.equal(matchExecutionToCall(makeExecs(1)[0], makeCalls(2)), null);
});

test('non-ambiguous unique assignments in a mixed component are still attributed while tied pairs are withheld', () => {
  const calls = [
    ...makeCalls(1, 'python3 -B reconcile_barrier.py', 10_000),
    { call_id: 'call_unique', timestamp: 10_000, window_start: 10_000, window_end: null, args: { command: 'pytest tests/test_unique.py' } },
  ];
  const execs = [
    ...makeExecs(2, 'python3 -B reconcile_barrier.py', 10_100),
    { id: 'exec_unique', command: 'pytest tests/test_unique.py', timestamp: 10_100, margin: 2000 },
  ];
  const matched = matchBatch(execs, calls);
  assert.equal(matched.size, 1);
  assert.equal(matched.get('exec_unique')?.call_id, 'call_unique');
});

test('child process inheritance via parent pid remains intact when parent is matched', async () => {
  const tracker = new SandboxTracker();
  const inherited = [];
  const baseNs = 1_700_000_000_000_000_000n;
  const containerId = 'a'.repeat(64);
  const events = [
    {
      event_id: 1,
      container_id: containerId,
      kind: 'exec_succeeded',
      pid: 200,
      ppid: 1,
      process_start_ns: String(baseNs),
      timestamp_ns: String(baseNs + 1_000_000n),
      executable: '/bin/sh',
      argv: ['/bin/sh', '-c', 'python3 child_worker.py'],
    },
    {
      event_id: 2,
      container_id: containerId,
      kind: 'exec_succeeded',
      pid: 201,
      ppid: 200,
      process_start_ns: String(baseNs + 2_000_000n),
      timestamp_ns: String(baseNs + 3_000_000n),
      executable: '/usr/bin/python3',
      argv: ['python3', 'child_worker.py'],
    },
  ];
  await processEvents(events, {
    sessionId: 'rtp-' + '1'.repeat(32),
    tracker,
    ingest: (execs) => new Map(execs.map((e) => [e.id, { call_id: 'call_parent' }])),
    descend: (row) => inherited.push(row),
  });
  assert.equal(inherited.length, 1);
  assert.equal(inherited[0].parent_call_id, 'call_parent');
  assert.equal(inherited[0].exec.pid, 201);
});

test('large group of 50 identical parallel commands resolves ambiguity quickly via duplicate-row/col fast path', () => {
  const calls = makeCalls(50);
  const execs = makeExecs(50);
  const t0 = performance.now();
  const matched = matchBatch(execs, calls);
  const elapsedMs = performance.now() - t0;
  assert.equal(matched.size, 0);
  assert.ok(elapsedMs < 500, `expected 50x50 identical ambiguity check under 500ms, took ${elapsedMs.toFixed(1)}ms`);
});
