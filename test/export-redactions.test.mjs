import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTraceJson, formatTraceMarkdown } from '../src/export.mjs';
import { formatTraceHtml } from '../src/export-html.mjs';

test('JSON and Markdown exports say how many secrets were hidden, like the HTML export', () => {
  const trace = { id: 'trace', redactions: 3, model: 'm', provider: 'p', requests: [], events: [] };

  assert.equal(JSON.parse(formatTraceJson(trace)).trace.redactions, 3);

  const markdown = formatTraceMarkdown(trace);
  assert.match(markdown, /Secrets hidden/);
  assert.match(markdown, /3/);

  // The HTML export already shows it; it must not change.
  assert.match(formatTraceHtml(trace), /Secrets hidden/);
});

test('exports without redactions stay as they were', () => {
  const trace = { id: 'clean', model: 'm', provider: 'p', requests: [], events: [] };
  assert.equal(Object.hasOwn(JSON.parse(formatTraceJson(trace)).trace, 'redactions'), false);
  assert.doesNotMatch(formatTraceMarkdown(trace), /Secrets hidden/);
  assert.doesNotMatch(formatTraceHtml(trace), /Secrets hidden/);
});
