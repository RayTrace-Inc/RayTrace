import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTraceJson, formatTraceMarkdown } from '../src/export.mjs';
import { formatTraceHtml } from '../src/export-html.mjs';

test('exports build and file warnings with their exchange and escapes HTML', () => {
  const trace = { id: 'trace', events: [{ exchange_id: 'e1', output_index: 2, fileClaims: [{ path: 'src/app.js', observedSnapshots: 1 }] }],
    claimFlags: [{ kind: 'build', reason: 'failed_run', summary: 'Build failed: <script>alert(1)</script>', exchange_id: 'e1', output_index: 2, evidence: { matched_calls: [{ exit_code: 1 }] } }] };
  const json = JSON.parse(formatTraceJson(trace));
  assert.deepEqual(json.trace.claim_flags, trace.claimFlags);
  assert.deepEqual(json.trace.file_claims, [{ path: 'src/app.js', observedSnapshots: 1, exchange_id: 'e1', output_index: 2 }]);
  const markdown = formatTraceMarkdown(trace);
  assert.match(markdown, /Claims that didn't check out/);
  assert.match(markdown, /src\/app\.js/);
  assert.doesNotMatch(markdown, /<script>/);
  const html = formatTraceHtml(trace);
  assert.match(html, /Claims that didn't check out/);
  assert.match(html, /src\/app\.js/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
});

test('exports test-run warnings with their exchange, reason and observed runs', () => {
  const warning = { reason: 'no_test_run', claim: 'All tests pass.', summary: 'Claimed tests passed, but no test run was recorded.', detail: 'Checked 3 earlier calls.', command: null, exit_code: null, observedRuns: 0 };
  const trace = { id: 'tests', events: [
    { kind: 'event', title: 'Model answer', exchange_id: 'e2', output_index: 0, testClaims: [{ ...warning, summary: `${warning.summary} <script>alert(1)</script>` }] },
  ] };
  const json = JSON.parse(formatTraceJson(trace));
  assert.deepEqual(json.trace.test_claims, [{ ...warning, summary: `${warning.summary} <script>alert(1)</script>`, exchange_id: 'e2', output_index: 0 }]);
  const markdown = formatTraceMarkdown(trace);
  assert.match(markdown, /Claims that didn't check out/);
  assert.match(markdown, /Claimed tests passed, but no test run was recorded\./);
  assert.doesNotMatch(markdown, /<script>/);
  const html = formatTraceHtml(trace);
  assert.match(html, /Claims that didn't check out/);
  assert.match(html, /Claimed tests passed, but no test run was recorded\./);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
});

test('exports remain usable for old traces without warnings', () => {
  const trace = { id: 'old', events: [] };
  const json = JSON.parse(formatTraceJson(trace)).trace;
  assert.deepEqual(json.claim_flags, []);
  assert.deepEqual(json.file_claims, []);
  assert.deepEqual(json.test_claims, []);
  assert.doesNotMatch(formatTraceMarkdown(trace), /Claims that didn't check out/);
  assert.doesNotMatch(formatTraceHtml(trace), /Claims that didn't check out/);
});
