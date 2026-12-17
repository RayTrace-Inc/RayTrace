import test from 'node:test';
import assert from 'node:assert/strict';
import { exchangesFromTranscript, forkTranscript } from './claude-code-adapter.mjs';

test('peels leading <system-reminder> blocks so trailing user prompt remains role user and clears compaction', () => {
  const lines = [
    {
      type: 'user',
      sessionId: 'sess-1',
      uuid: 'u1',
      timestamp: '2026-01-01T00:00:00Z',
      message: { role: 'user', content: 'First prompt' },
    },
    {
      type: 'assistant',
      sessionId: 'sess-1',
      uuid: 'a1',
      timestamp: '2026-01-01T00:00:01Z',
      message: { id: 'm1', model: 'claude-sonnet-4-6', role: 'assistant', content: [{ type: 'text', text: 'Done 1' }] },
    },
    {
      type: 'system',
      sessionId: 'sess-1',
      subtype: 'compact_boundary',
      uuid: 'c1',
      timestamp: '2026-01-01T00:00:02Z',
    },
    {
      type: 'user',
      sessionId: 'sess-1',
      uuid: 'u2',
      timestamp: '2026-01-01T00:00:03Z',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: '<system-reminder>\nAttribution for git commits\n</system-reminder>' },
          { type: 'text', text: 'Second real prompt' },
        ],
      },
    },
    {
      type: 'assistant',
      sessionId: 'sess-1',
      uuid: 'a2',
      timestamp: '2026-01-01T00:00:04Z',
      message: { id: 'm2', model: 'claude-sonnet-4-6', role: 'assistant', content: [{ type: 'text', text: 'Done 2' }] },
    },
  ];

  const rows = exchangesFromTranscript(lines, { sessionId: 'sess-1', final: true });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1].request.payload.input.map((i) => i.role), ['developer', 'user']);
  assert.equal(rows[1].request.payload.input[1].content[0].text, 'Second real prompt');
  assert.equal(rows[1].compacted_from_span_id, undefined);

  const fork = forkTranscript(lines.map((l) => JSON.stringify(l)).join('\n'), { spanId: rows[1].span_id });
  assert.ok(fork);
  assert.equal(fork.promptTimes.length, 2);
  assert.equal(fork.promptIndex, 1);
});

test('inline leading <system-reminder> before user text in a single string still yields user item', () => {
  const lines = [
    {
      type: 'user',
      uuid: 'u1',
      timestamp: '2026-01-01T00:00:00Z',
      message: { role: 'user', content: '<system-reminder>\nRule\n</system-reminder>\n\nList the directory' },
    },
    {
      type: 'assistant',
      uuid: 'a1',
      timestamp: '2026-01-01T00:00:01Z',
      message: { id: 'm1', model: 'claude-sonnet-4-6', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    },
  ];
  const rows = exchangesFromTranscript(lines, { sessionId: 'sess-2', final: true });
  assert.deepEqual(rows[0].request.payload.input.map((i) => i.role), ['developer', 'user']);
  assert.equal(rows[0].request.payload.input[1].content[0].text, 'List the directory');
});
