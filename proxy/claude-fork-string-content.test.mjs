import test from 'node:test';
import assert from 'node:assert/strict';

import { forkTranscript, claudeCodeSpanId } from './claude-code-adapter.mjs';

test('forkTranscript handles prior assistant entries with string message.content', () => {
  const lines = [
    JSON.stringify({ type: 'user', sessionId: 's1', timestamp: '2026-01-01T00:00:00Z', message: { content: 'hi' } }),
    JSON.stringify({ type: 'assistant', sessionId: 's1', requestId: 'r1', timestamp: '2026-01-01T00:00:01Z', message: { id: 'm1', model: 'claude-sonnet-4', content: 'hello' } }),
    JSON.stringify({
      type: 'assistant',
      sessionId: 's1',
      requestId: 'r2',
      timestamp: '2026-01-01T00:00:02Z',
      message: { id: 'm2', model: 'claude-sonnet-4', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }] },
    }),
    JSON.stringify({ type: 'user', sessionId: 's1', timestamp: '2026-01-01T00:00:03Z', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] } }),
    JSON.stringify({ type: 'assistant', sessionId: 's1', requestId: 'r3', timestamp: '2026-01-01T00:00:04Z', message: { id: 'm3', model: 'claude-sonnet-4', content: [{ type: 'text', text: 'world' }] } }),
  ].join('\n');

  const forked = forkTranscript(lines, { spanId: claudeCodeSpanId('s1', 'r3') });
  assert.deepEqual(forked.priorCalls, ['toolu_1']);
  assert.ok(forked.text.includes('hello'));
  assert.ok(!forked.text.includes('world'));
});
