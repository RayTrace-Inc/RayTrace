import test from 'node:test';
import assert from 'node:assert/strict';
import { formatReport } from '../src/report.mjs';

const trace = (calls) => ({
  id: 'turn_1', status: 'complete', model: 'claude-sonnet-4', sandboxId: 'rtp-' + 'a'.repeat(32),
  requests: [], callVerifications: calls,
});

test('the PR comment says when the agent report disagrees with the sandbox', () => {
  const body = formatReport(trace([
    { kind: 'command', name: 'Bash', proposed: 'npm test', verified: true, exit_code: 0, reported_check: 'exit_code_differs' },
    { kind: 'command', name: 'Bash', proposed: 'npm run lint', verified: true, exit_code: 0, reported_check: 'agrees' },
  ]));
  assert.match(body, /reported a different exit code/);
  assert.match(body, /npm test/);
  // Only the diverged command is called out.
  assert.equal((body.match(/reported a different/g) || []).length, 1);
});

test('a run time divergence is named too', () => {
  const body = formatReport(trace([
    { kind: 'command', name: 'Bash', proposed: 'make build', verified: true, exit_code: 0, reported_check: 'duration_differs' },
  ]));
  assert.match(body, /reported a different run time/);
});

test('a comment with agreeing or unreported results does not mention it', () => {
  const body = formatReport(trace([
    { kind: 'command', name: 'Bash', proposed: 'npm test', verified: true, exit_code: 0, reported_check: 'agrees' },
    { kind: 'command', name: 'Bash', proposed: 'npm run lint', verified: true, exit_code: 0, reported_check: null },
  ]));
  assert.doesNotMatch(body, /reported a different/);
});
