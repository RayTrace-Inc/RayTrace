import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTraceJson, formatTraceMarkdown } from '../src/export.mjs';

const CALL = { call_id: 'call_1', kind: 'command', name: 'bash', status: 'verified', verified: true,
  proposed: 'apply_patch', argv: ['apply_patch'], exit_code: 0, reported_check: 'agrees',
  network: ['registry.npmjs.org:443'],
  snapshot: { changes: [{ path: 'src/app.js', status: 'M', added: 4, removed: 1 }, { path: 'src/new.js', status: 'A', added: 10, removed: 0 }],
    too_big: ['dist/bundle.js'] } };

test('Markdown export lists the files changed and the network destinations the HTML export shows', () => {
  const trace = { id: 'trace', callVerifications: [CALL], events: [] };
  const markdown = formatTraceMarkdown(trace);

  assert.match(markdown, /## Files changed/);
  assert.match(markdown, /src\/app\.js/);
  assert.match(markdown, /modified/);
  assert.match(markdown, /\+4/);
  assert.match(markdown, /dist\/bundle\.js/);

  assert.match(markdown, /## Network destinations/);
  assert.match(markdown, /registry\.npmjs\.org:443/);

  // JSON already carries both inside call_verifications; nothing changes there.
  const json = JSON.parse(formatTraceJson(trace)).trace.call_verifications[0];
  assert.deepEqual(json.snapshot.changes.map((change) => change.path), ['src/app.js', 'src/new.js']);
  assert.deepEqual(json.network, ['registry.npmjs.org:443']);
});

test('Markdown export stays quiet when nothing was changed or contacted', () => {
  const trace = { id: 'quiet', callVerifications: [{ call_id: 'call_1', kind: 'command', proposed: 'ls', exit_code: 0 }], events: [] };
  const markdown = formatTraceMarkdown(trace);
  assert.doesNotMatch(markdown, /## Files changed/);
  assert.doesNotMatch(markdown, /## Network destinations/);
});
