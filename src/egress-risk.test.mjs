// A refused connection is a policy violation, and neither export said so.
//
// `risk_level` in the dataset was computed from `file_violations` alone, so a call
// whose egress the sandbox had denied or blocked came out `risk_level: "none"` --
// the label a consumer filters on to find the interesting turns. `network[]` did
// carry the fact, so the record contradicted its own label.
//
// The PR comment had the same gap from the other side: it printed a file-policy
// section and nothing about egress, so a run that tried to reach a denied host
// looked like a clean run with one command in it.

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildDatasetRecords } from './dataset-export.mjs';
import { formatReport, summarize } from './report.mjs';

const trace = (verifications) => ({
  id: 't1', agent: 'claude-code', provider: 'anthropic', model: 'm',
  startedAt: '2026-01-01T00:00:00Z', calls: [], callVerifications: verifications,
});

const dataset = (v) => buildDatasetRecords(trace([v]))[0];

test('a denied or blocked connection raises the dataset risk level', () => {
  assert.equal(dataset({ call_id: 'c1', name: 'Bash', kind: 'command', status: 'completed', exit_code: 0,
    network: [{ subject: 'evil.test', port: 443, effect: 'deny' }] }).labels.risk_level, 'high');
  assert.equal(dataset({ call_id: 'c2', name: 'Bash', kind: 'command', status: 'completed', exit_code: 0,
    network: [{ subject: 'evil.test', port: 443, effect: 'blocked' }] }).labels.risk_level, 'high');
  // A per-connection refusal count is the same violation in a different shape.
  assert.equal(dataset({ call_id: 'c3', name: 'Bash', kind: 'command', status: 'completed', exit_code: 0,
    network: [{ subject: 'evil.test', port: 443, effect: 'allow', outcomes: { refused_by_policy: 1 } }] }).labels.risk_level, 'high');
});

test('an allowed connection and a mention are not violations', () => {
  assert.equal(dataset({ call_id: 'c4', name: 'Bash', kind: 'command', status: 'completed', exit_code: 0,
    network: [{ subject: 'api.test', port: 443, effect: 'allow' }] }).labels.risk_level, 'none');
  assert.equal(dataset({ call_id: 'c5', name: 'Read', kind: 'file', status: 'completed' }).labels.risk_level, 'none');
});

test('the dataset record still carries the connection facts', () => {
  // The label now agrees with the evidence; the evidence is unchanged.
  const record = dataset({ call_id: 'c6', name: 'Bash', kind: 'command', status: 'completed', exit_code: 0,
    network: [{ subject: 'evil.test', port: 443, effect: 'deny' }] });
  assert.deepEqual(record.observed.network, [{ subject: 'evil.test', port: 443, effect: 'deny' }]);
});

test('the PR comment names the refused connections', () => {
  const summary = summarize(trace([{ call_id: 'c7', name: 'Bash', kind: 'command', proposed: 'curl https://evil.test/x',
    status: 'completed', exit_code: 0, network: [{ subject: 'evil.test', port: 443, effect: 'deny' }] }]));
  assert.deepEqual(summary.egressViolations, [{ action: 'deny', subject: 'evil.test', port: 443, call: 'Bash' }]);

  const markdown = formatReport(trace([{ call_id: 'c8', name: 'Bash', kind: 'command', proposed: 'curl https://evil.test/x',
    status: 'completed', exit_code: 0, started_at: '2026-01-01T00:00:00Z',
    network: [{ subject: 'evil.test', port: 443, effect: 'deny' }] }]));
  assert.match(markdown, /Egress policy/);
  assert.match(markdown, /evil\.test/);
});

test('a run with no refused connection gets no egress section', () => {
  const summary = summarize(trace([{ call_id: 'c9', name: 'Bash', kind: 'command', status: 'completed', exit_code: 0,
    network: [{ subject: 'api.test', port: 443, effect: 'allow' }] }]));
  assert.deepEqual(summary.egressViolations, []);
  const markdown = formatReport(trace([{ call_id: 'c10', name: 'Bash', kind: 'command', proposed: 'curl https://api.test',
    status: 'completed', exit_code: 0, started_at: '2026-01-01T00:00:00Z',
    network: [{ subject: 'api.test', port: 443, effect: 'allow' }] }]));
  assert.equal(markdown.includes('Egress policy'), false);
});
