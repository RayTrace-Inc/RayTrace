import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTraceOtlp } from '../src/otlp-export.mjs';

test('OTLP export sets span error when verification.error is set and reads nested function.name', () => {
  const otlp = JSON.parse(formatTraceOtlp({
    id: 'trace-otlp-err',
    status: 'completed',
    provider: 'openai',
    model: 'gpt-5',
    startedAt: '2026-12-12T00:00:00.000Z',
    endedAt: '2026-12-12T00:00:05.000Z',
    requests: [{ id: 'ex-1', model: 'gpt-5', startedAt: '2026-12-12T00:00:00.000Z', completedAt: '2026-12-12T00:00:01.000Z' }],
    events: [
      {
        title: 'Tool call: tool',
        exchange_id: 'ex-1',
        time: '2026-12-12T00:00:01.000Z',
        raw: JSON.stringify({ type: 'tool_call', tool_call_id: 'tc-1', function: { name: 'Bash', arguments: '{"command":"sleep 999"}' } }),
      },
    ],
    callVerifications: [
      { call_id: 'tc-1', exchange_id: 'ex-1', name: 'Bash', status: 'completed', verified: true, error: 'ETIMEDOUT: command timed out' },
    ],
  }));

  const spans = otlp.resourceSpans[0].scopeSpans[0].spans;
  const toolSpan = spans.find((s) => s.name.startsWith('execute_tool '));
  assert.ok(toolSpan);
  assert.equal(toolSpan.name, 'execute_tool Bash');
  assert.equal(toolSpan.attributes.find((a) => a.key === 'gen_ai.tool.name')?.value?.stringValue, 'Bash');
  assert.equal(toolSpan.status.code, 2);
});
