import assert from 'node:assert/strict';
import test from 'node:test';

import { formatTraceMarkdown } from '../src/export.mjs';
import { formatTraceHtml, timelineEventDetails } from '../src/export-html.mjs';

function makeTrace() {
  return {
    id: 'turn_payloads_1',
    provider: 'gemini',
    model: 'gemini-2.5-flash',
    status: 'completed',
    title: 'Inspect files',
    promptRaw: 'Inspect files',
    answer: 'Done.',
    startedAt: '2026-12-03T10:00:00.000Z',
    endedAt: '2026-12-03T10:00:05.000Z',
    requests: [],
    events: [
      {
        kind: 'command',
        title: 'Tool call: run_shell_command',
        status: 'completed',
        time: '2026-12-03T10:00:01.000Z',
        raw: JSON.stringify({ functionCall: { id: 'gem_1', name: 'run_shell_command', args: { command: 'ls -la' } } }),
      },
      {
        kind: 'command',
        title: 'Tool result: run_shell_command',
        status: 'completed',
        time: '2026-12-03T10:00:02.000Z',
        raw: JSON.stringify({ functionResponse: { id: 'gem_1', name: 'run_shell_command', response: { output: 'README.md' } } }),
      },
      {
        kind: 'command',
        title: 'Tool result: custom_tool',
        status: 'completed',
        time: '2026-12-03T10:00:03.000Z',
        raw: JSON.stringify({ call_id: 'cust_1', type: 'tool_result', result: 'custom-result-body' }),
      },
    ],
    callVerifications: [],
  };
}

test('timelineEventDetails extracts Gemini functionCall/functionResponse and raw.result payloads', () => {
  const trace = makeTrace();
  const call = timelineEventDetails(trace.events[0], JSON.parse(trace.events[0].raw));
  assert.equal(call.callId, 'gem_1');
  assert.deepEqual(call.argBody, { command: 'ls -la' });

  const gemRes = timelineEventDetails(trace.events[1], JSON.parse(trace.events[1].raw));
  assert.equal(gemRes.callId, 'gem_1');
  assert.equal(gemRes.resultBody, 'README.md');

  const custRes = timelineEventDetails(trace.events[2], JSON.parse(trace.events[2].raw));
  assert.equal(custRes.callId, 'cust_1');
  assert.equal(custRes.resultBody, 'custom-result-body');
});

test('HTML and Markdown exports render Gemini functionCall/functionResponse and raw.result payloads', () => {
  const trace = makeTrace();
  const html = formatTraceHtml(trace);
  assert.match(html, /ls -la/);
  assert.match(html, /README\.md/);
  assert.match(html, /custom-result-body/);

  const md = formatTraceMarkdown(trace);
  assert.match(md, /ls -la/);
  assert.match(md, /README\.md/);
  assert.match(md, /custom-result-body/);
});
