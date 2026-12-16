import test from 'node:test';
import assert from 'node:assert/strict';
import { matchBatch, matchExecutionToCall } from './execution-correlation.mjs';

test('matchBatch and matchExecutionToCall withhold ownership on indistinguishable parallel ties', () => {
  const candidates = [
    { call_id: 'call_1', timestamp: 10_000, window_start: 10_000, window_end: null, args: { command: 'python3 -B reconcile_barrier.py' } },
    { call_id: 'call_2', timestamp: 10_000, window_start: 10_000, window_end: null, args: { command: 'python3 -B reconcile_barrier.py' } },
  ];
  const execs = [
    { id: 'exec_1', command: 'python3 -B reconcile_barrier.py', timestamp: 10_100, margin: 2000 },
    { id: 'exec_2', command: 'python3 -B reconcile_barrier.py', timestamp: 10_100, margin: 2000 },
  ];
  assert.equal(matchBatch(execs, candidates).size, 0);
  assert.equal(matchExecutionToCall(execs[0], candidates), null);
});
