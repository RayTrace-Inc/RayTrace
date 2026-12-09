import test from 'node:test';
import assert from 'node:assert/strict';
import { formatReport } from '../src/report.mjs';

const trace = (overrides = {}) => ({
  id: 'turn_1', status: 'complete', model: 'claude-sonnet-4',
  requests: [], callVerifications: [], events: [],
  ...overrides,
});

test('the PR comment lists claims the evidence did not back', () => {
  const body = formatReport(trace({
    claimFlags: [{ kind: 'build', summary: 'Build failed: npm run build exited 1.', exchange_id: 'e1', output_index: 1 }],
    events: [
      { exchange_id: 'e2', output_index: 0, fileClaims: [{ path: 'src/app.js' }] },
      { exchange_id: 'e3', output_index: 2, testClaims: [{ summary: 'Claimed tests passed, but no test run was recorded.' }] },
    ],
  }));
  assert.match(body, /Claims that didn't check out:\*\* 3/);
  assert.match(body, /Build failed: npm run build exited 1\./);
  assert.match(body, /Claimed an edit to src\/app\.js, but no matching change was recorded\./);
  assert.match(body, /Claimed tests passed, but no test run was recorded\./);
});

test('a report without claim warnings does not mention them', () => {
  const body = formatReport(trace());
  assert.doesNotMatch(body, /Claims that didn't check out/);
});

test('claim summaries are escaped and secrets are redacted', () => {
  const body = formatReport(trace({
    claimFlags: [{ kind: 'install', summary: 'Claimed <b>done</b> with token sk-or-abcdefghijklmnopqrstuvwx' }],
  }));
  assert.doesNotMatch(body, /<b>done<\/b>/, 'raw HTML never reaches the comment');
  assert.match(body, /&lt;b&gt;done&lt;\/b&gt;/, 'it is shown, escaped');
  assert.doesNotMatch(body, /sk-or-abcdefghijklmnopqrstuvwx/, 'the token is gone');
  assert.match(body, /\[REDACTED\]/);
  assert.match(body, /1 value that looked like secrets was hidden/);
});

test('the claim list is bounded like the commands list', () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ kind: 'test', summary: `Claim ${i} did not check out.` }));
  const body = formatReport(trace({ claimFlags: many }));
  assert.match(body, /Claims that didn't check out:\*\* 12/);
  assert.match(body, /…and 2 more/);
});

test('a missing events list leaves the rest of the report intact', () => {
  const body = formatReport({ id: 'turn_2', status: 'complete', model: 'm', requests: [] });
  assert.match(body, /### RayTrace run report/);
  assert.match(body, /No commands were run\./);
});
