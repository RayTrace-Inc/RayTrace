import assert from 'node:assert/strict';
import test from 'node:test';

import { reportedResult } from '../dashboard/app/trace-utils.ts';
import { scoreCall, storyFor } from '../dashboard/app/story-data.ts';

function makeTrace() {
  const firstCall = {
    call_id: 'c1',
    exchange_id: 'ex1',
    output_index: 0,
    name: 'Bash',
    kind: 'command',
    category: 'read',
    proposed: 'ls',
    args: { command: 'ls' },
    description: null,
    verified: false,
    status: 'completed',
    error: null,
    match_score: null,
    match_basis: null,
    reported_check: null,
    descendant_count: 0,
    exec_id: null,
    pid: null,
    exit_code: null,
    started_at: null,
    ended_at: null,
    argv: null,
    descendants: [],
    snapshot: null,
    fileTargets: [],
    file_violations: [],
    egress_violations: [],
  };
  const secondCall = {
    ...firstCall,
    exchange_id: 'ex2',
    proposed: 'cat missing.txt',
    args: { command: 'cat missing.txt' },
  };
  const events = [
    { kind: 'call', title: 'Tool call: Bash', exchange_id: 'ex1', output_index: 0, time: '2026-12-01T00:00:00Z', raw: JSON.stringify({ call_id: 'c1', name: 'Bash', arguments: '{"command":"ls"}' }) },
    { kind: 'result', title: 'Tool result: Bash', exchange_id: 'ex2', output_index: 0, time: '2026-12-01T00:00:01Z', raw: JSON.stringify({ call_id: 'c1', output: 'Process exited with code 0\nok' }) },
    { kind: 'call', title: 'Tool call: Bash', exchange_id: 'ex2', output_index: 0, time: '2026-12-01T00:00:02Z', raw: JSON.stringify({ call_id: 'c1', name: 'Bash', arguments: '{"command":"cat missing.txt"}' }) },
    { kind: 'result', title: 'Tool result: Bash', exchange_id: 'ex3', output_index: 0, time: '2026-12-01T00:00:03Z', raw: JSON.stringify({ call_id: 'c1', output: 'Process exited with code 1\nNo such file' }) },
  ];
  return {
    trace: {
      id: 'trace-reused',
      title: 'Inspect files',
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      startedAt: '2026-12-01T00:00:00Z',
      endedAt: '2026-12-01T00:00:04Z',
      requests: [],
      events,
      callVerifications: [firstCall, secondCall],
    },
    firstCall,
    secondCall,
  };
}

test('reportedResult resolves the matching result for each call when call_id is reused across exchanges', () => {
  const { trace, firstCall, secondCall } = makeTrace();
  assert.equal(reportedResult(trace.events, firstCall.call_id, firstCall).state, 'ok');
  assert.equal(reportedResult(trace.events, secondCall.call_id, secondCall).state, 'failed');
  assert.equal(reportedResult(trace.events, secondCall.call_id, secondCall).code, 1);
});

test('scoreCall and storyFor use the selected call instead of the first call with the same call_id', () => {
  const { trace, secondCall } = makeTrace();
  const scored = scoreCall(trace, secondCall, 1);
  assert.equal(scored.reasons.some((r) => r.includes('Failed as reported to the agent (exit 1)')), true);

  const story = storyFor(trace, secondCall);
  assert.equal(story.proposed, 'cat missing.txt');
  assert.equal(story.observed.some((line) => line.includes('failed (exit 1)')), true);
});

test('reportedResult does not steal a later exchange result when an earlier call with the same call_id went unanswered', () => {
  const { trace, firstCall, secondCall } = makeTrace();
  // Drop ex1's result so only ex2's call has a result
  const eventsWithoutFirstResult = trace.events.filter((ev, idx) => idx !== 1);
  assert.equal(reportedResult(eventsWithoutFirstResult, firstCall.call_id, firstCall).state, 'none');
  assert.equal(reportedResult(eventsWithoutFirstResult, secondCall.call_id, secondCall).state, 'failed');
});
