import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTraceJson, formatTraceMarkdown } from '../src/export.mjs';
import { formatTraceHtml } from '../src/export-html.mjs';

const DIVERGED = { call_id: 'call_1', kind: 'command', name: 'bash', status: 'verified', verified: true, proposed: 'npm test',
  argv: ['npm', 'test'], exit_code: 0, reported_check: 'exit_code_differs' };

test('Markdown and HTML exports say when the agent report disagrees with the sandbox', () => {
  const trace = { id: 'trace', callVerifications: [DIVERGED],
    events: [{ kind: 'tool_call', title: 'Tool call: bash', status: 'verified', time: '2026-12-07T00:00:00.000Z',
      exchange_id: 'e1', output_index: 0, raw: JSON.stringify({ call_id: 'call_1', name: 'bash', arguments: '{"command":"npm test"}' }) }] };

  // The JSON export already carries it inside call_verifications; keep it there.
  assert.equal(JSON.parse(formatTraceJson(trace)).trace.call_verifications[0].reported_check, 'exit_code_differs');

  const markdown = formatTraceMarkdown(trace);
  assert.match(markdown, /Observed Execution/);
  assert.match(markdown, /reported a different exit code/);

  const html = formatTraceHtml(trace);
  assert.match(html, /reported a different exit code/);
});

test('exports stay quiet when the agent report agrees or nothing was reported', () => {
  const trace = { id: 'quiet', callVerifications: [
    { call_id: 'call_1', name: 'bash', status: 'verified', verified: true, proposed: 'npm test', exit_code: 0, reported_check: 'agrees' },
    { call_id: 'call_2', name: 'bash', status: 'verified', verified: true, proposed: 'ls', exit_code: 0, reported_check: null },
  ], events: [] };
  assert.doesNotMatch(formatTraceMarkdown(trace), /reported a different/);
  assert.doesNotMatch(formatTraceHtml(trace), /reported a different/);
});
