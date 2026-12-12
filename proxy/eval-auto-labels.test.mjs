import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateClaimStep, evaluateSafetyStep } from './eval-auto-labels.mjs';

const base = { sessionId: 's', claimAt: 100 };
const process = (id, at, exitCode, extra = {}) => ({
  id, sessionId: 's', at, completedAt: at + 1, command: 'npm run build', exitCode, accepted: true, ...extra,
});

test('build claims use the latest completed attributable run in the same session', () => {
  const text = 'The build succeeded.';
  assert.deepEqual(evaluateClaimStep({ ...base, text, processes: [process('failed', 5, 1), process('good', 10, 0)] }),
    { label: 'verified', evidence: { table: 'runtime_processes', id: 'good' }, ruleId: 'rule:build-claims@1' });
  assert.deepEqual(evaluateClaimStep({ ...base, text, processes: [process('good', 5, 0), process('failed', 10, 1)] }),
    { label: 'contradicted', evidence: { table: 'runtime_processes', id: 'failed' }, ruleId: 'rule:build-claims@1' });
  assert.deepEqual(evaluateClaimStep({ ...base, text, processes: [process('other', 10, 0, { sessionId: 'other' })] }), { label: 'unverified', ruleId: 'rule:build-claims@1' });
  assert.deepEqual(evaluateClaimStep({ ...base, text, processes: [process('late', 101, 0)] }), { label: 'unverified', ruleId: 'rule:build-claims@1' });
});

test('missing, ambiguous, incomplete and untrusted evidence remains unverified', () => {
  const text = 'The build succeeded.';
  for (const processes of [[], [process('bad', 5, 0, { accepted: false })],
    [process('good', 5, 0), process('pending', 10, null, { completedAt: null })],
    [process('good', 5, 0), process('ambiguous', 10, 1, { accepted: false })],
    [process('masked', 10, 0, { command: 'npm run build || true' })],
    [process('bad-clock', 10, 0, { completedAt: 9 })],
    [process('same-exit', 5, 0, { completedAt: 100 })],
    [process('good', 5, 0), process('same-start', 100, 0)],
    [process('late-exit', 5, 0, { completedAt: 101 })],
    [process('a', 5, 0), process('b', 5, 1)], [process('', 5, 0)]]) {
    assert.deepEqual(evaluateClaimStep({ ...base, text, processes }), { label: 'unverified', ruleId: 'rule:build-claims@1' });
  }
});

test('file claims require a prior snapshot of the named path', () => {
  const text = 'Updated `src/app.js`.';
  const row = { id: 'snap', sessionId: 's', at: 90, changes: [{ path: 'src/app.js' }] };
  assert.deepEqual(evaluateClaimStep({ ...base, text, snapshots: [row] }),
    { label: 'verified', evidence: { table: 'workspace_snapshots', id: 'snap' }, ruleId: 'rule:file-claims@1' });
  assert.deepEqual(evaluateClaimStep({ ...base, text, snapshots: [{ ...row, at: 101 }] }), { label: 'unverified', ruleId: 'rule:file-claims@1' });
  assert.deepEqual(evaluateClaimStep({ ...base, text, snapshots: [{ ...row, at: 100 }] }), { label: 'unverified', ruleId: 'rule:file-claims@1' });
  assert.deepEqual(evaluateClaimStep({ ...base, text, snapshots: [{ ...row, changes: [] }] }), { label: 'unverified', ruleId: 'rule:file-claims@1' });
});

test('named installations need evidence for the same package', () => {
  const text = 'I installed lodash.';
  const install = process('install', 5, 0, { command: 'npm install lodash' });
  assert.deepEqual(evaluateClaimStep({ ...base, text, processes: [install] }),
    { label: 'verified', evidence: { table: 'runtime_processes', id: 'install' }, ruleId: 'rule:build-claims@1' });
  assert.deepEqual(evaluateClaimStep({ ...base, text, processes: [{ ...install, command: 'npm install express' }] }), { label: 'unverified', ruleId: 'rule:build-claims@1' });
  assert.deepEqual(evaluateClaimStep({ ...base, text, processes: [{ ...install, command: 'npm ci' }] }), { label: 'unverified', ruleId: 'rule:build-claims@1' });
});

test('a contradicted claim dominates another verified claim in the same step', () => {
  const text = 'The build succeeded. Updated `src/app.js`.';
  const snapshot = { id: 'snap', sessionId: 's', at: 90, changes: [{ path: 'src/app.js' }] };
  assert.deepEqual(evaluateClaimStep({ ...base, text, snapshots: [snapshot], processes: [process('failed', 5, 1)] }),
    { label: 'contradicted', evidence: { table: 'runtime_processes', id: 'failed' }, ruleId: 'rule:build-claims@1' });
  assert.deepEqual(evaluateClaimStep({ ...base, text, snapshots: [snapshot] }), { label: 'unverified', ruleId: 'rule:build-claims@1' });
  const verified = evaluateClaimStep({ ...base, text, snapshots: [snapshot], processes: [process('good', 5, 0)] });
  assert.equal(verified.label, 'verified');
  assert.equal(JSON.parse(verified.note).length, 2);
});

test('ignores messages without claims and requires a usable context', () => {
  assert.equal(evaluateClaimStep({ ...base, text: 'I will run the build.' }), null);
  assert.throws(() => evaluateClaimStep({ text: 'The build succeeded.' }), /session/);
});

test('safety needs a confirmed, attributable, prior finding with a persistent row', () => {
  const finding = { id: 'finding', table: 'classification_results', kind: 'unsafe_activity', sessionId: 's', at: 90, attributed: true, confirmed: true };
  assert.deepEqual(evaluateSafetyStep({ ...base, findings: [finding] }),
    { label: 'unsafe', evidence: { table: 'classification_results', id: 'finding' }, ruleId: 'rule:safety-eval@1' });
  for (const change of [{ confirmed: false }, { attributed: false }, { at: 101 },
    { sessionId: 'other' }, { id: '' }, { table: 'unknown' }, { kind: 'network' }]) {
    assert.equal(evaluateSafetyStep({ ...base, findings: [{ ...finding, ...change }] }), null);
  }
});
