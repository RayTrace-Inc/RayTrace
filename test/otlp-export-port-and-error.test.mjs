import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTraceOtlp } from '../src/otlp-export.mjs';

test('formatTraceOtlp parses host/port from network subject when port is omitted and marks refused/error status as OTel errors', () => {
  const trace = {
    id: 'trace-otlp-1',
    createdAt: '2026-01-01T00:00:00Z',
    events: [
      {
        title: 'Tool call: Bash',
        time: '2026-01-01T00:00:01Z',
        exchange_id: 'ex-1',
        output_index: 0,
        raw: JSON.stringify({ call_id: 'c1', name: 'Bash', arguments: '{}' }),
      },
    ],
    callVerifications: [
      {
        exchange_id: 'ex-1',
        call_id: 'c1',
        output_index: 0,
        status: 'error',
        activity: [
          { kind: 'network', subject: '169.254.169.254:80', effect: 'refused', ip: '169.254.169.254' },
        ],
      },
    ],
  };

  const out = JSON.parse(formatTraceOtlp(trace));
  const spans = out.resourceSpans[0].scopeSpans[0].spans;
  const toolSpan = spans.find((s) => s.name === 'execute_tool Bash');
  const netSpan = spans.find((s) => s.name === 'connect 169.254.169.254:80');
  assert.equal(toolSpan.status.code, 2);
  assert.equal(netSpan.status.code, 2);
  assert.equal(netSpan.attributes.find((a) => a.key === 'server.address').value.stringValue, '169.254.169.254');
  assert.equal(netSpan.attributes.find((a) => a.key === 'server.port').value.intValue, '80');
});
