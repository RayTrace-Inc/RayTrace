import assert from 'node:assert/strict';
import test from 'node:test';
import { actions, comparisonLoadAction, firstDifference, identityModels } from '../dashboard/app/run-comparison-data.ts';

function anthropicTrace(id, callId, command) {
  return {
    id,
    title: 'Fix failing test',
    model: 'claude-sonnet-4-5',
    provider: 'anthropic',
    startedAt: '2026-12-09T01:00:00.000Z',
    requests: [{
      id: 'ex-1',
      model: 'claude-sonnet-4-5',
      input: 100,
      output: 20,
      cost: 0.001,
      durationMs: 500,
      startedAt: '2026-12-09T01:00:00.000Z',
      completedAt: '2026-12-09T01:00:00.500Z',
    }],
    events: [
      { title: 'Context assembled', raw: JSON.stringify({ exchange_id: 'ex-1' }) },
      {
        title: 'Tool call: Bash',
        exchange_id: 'ex-1',
        output_index: 0,
        raw: JSON.stringify({ type: 'tool_use', id: callId, name: 'Bash', input: { command } }),
      },
    ],
    evidence: [],
  };
}

test('actions and firstDifference preserve Anthropic tool_use id as callId for evidence deep links', () => {
  const baseline = anthropicTrace('trace-a', 'toolu_abc123', 'npm test');
  const comparison = anthropicTrace('trace-b', 'toolu_xyz999', 'npm run lint');

  assert.equal(actions(baseline)[0]?.callId, 'toolu_abc123');
  assert.equal(actions(comparison)[0]?.callId, 'toolu_xyz999');

  const diff = firstDifference(baseline, comparison);
  assert.equal(diff?.kind, 'call');
  assert.equal(diff?.a?.callId, 'toolu_abc123');
  assert.equal(diff?.b?.callId, 'toolu_xyz999');
});

test('identityModels falls back to trace.model when requests array is empty or lacks model names', () => {
  const emptyRequests = {
    id: 'trace-empty',
    title: 'Incomplete run',
    model: 'claude-sonnet-4-5',
    provider: 'anthropic',
    startedAt: '2026-12-09T01:00:00.000Z',
    requests: [],
    events: [],
    evidence: [],
  };
  assert.deepEqual(identityModels(emptyRequests), ['claude-sonnet-4-5']);

  const withModels = {
    ...emptyRequests,
    requests: [
      { id: 'r1', model: 'claude-haiku-4-5', input: 10, output: 5, cost: 0.001, durationMs: 100, startedAt: '2026-12-09T01:00:00.000Z' },
      { id: 'r2', model: 'claude-sonnet-4-5', input: 10, output: 5, cost: 0.001, durationMs: 100, startedAt: '2026-12-09T01:00:01.000Z' },
    ],
  };
  assert.deepEqual(identityModels(withModels), ['claude-haiku-4-5', 'claude-sonnet-4-5']);
});

test('comparisonLoadAction resets stale comparison state when pair is incomplete or identical', () => {
  assert.equal(comparisonLoadAction(false, 'a', 'b'), 'reset');
  assert.equal(comparisonLoadAction(true, 'a', ''), 'reset');
  assert.equal(comparisonLoadAction(true, 'a', 'a'), 'reset');
  assert.equal(comparisonLoadAction(true, 'a', 'b'), 'load');
});
