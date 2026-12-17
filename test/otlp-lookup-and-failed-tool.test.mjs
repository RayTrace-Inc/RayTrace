import test from 'node:test';
import assert from 'node:assert/strict';

import { formatTraceOtlp } from '../src/otlp-export.mjs';

test('treats DNS lookup facts as runtime evidence rather than connect spans, and exports Failed unverified tools with ERROR status', () => {
  const json = formatTraceOtlp({
    id: 'trace-otlp-lookup',
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:00:02.000Z',
    events: [
      {
        kind: 'tool_call',
        title: 'Tool call: Bash',
        time: '2026-01-01T00:00:00.100Z',
        exchange_id: 'ex-1',
        raw: { call_id: 'c1', name: 'Bash' },
      },
      {
        kind: 'tool_call',
        title: 'Tool call: mcp__fetch',
        time: '2026-01-01T00:00:01.000Z',
        exchange_id: 'ex-1',
        status: 'Failed',
        raw: { call_id: 'c2', name: 'mcp__fetch' },
      },
    ],
    callVerifications: [
      {
        exchange_id: 'ex-1',
        call_id: 'c1',
        verified: true,
        exit_code: 0,
        activity: [
          { kind: 'network', effect: 'lookup', subject: 'api.github.com', host: 'api.github.com' },
          { kind: 'network', effect: 'connect', subject: 'api.github.com:443', host: 'api.github.com', ip: '140.82.116.6', port: 443 },
        ],
      },
    ],
  });

  const spans = JSON.parse(json).resourceSpans[0].scopeSpans[0].spans;
  const connectSpans = spans.filter((s) => s.name.startsWith('connect '));
  assert.equal(connectSpans.length, 1);
  assert.equal(connectSpans[0].name, 'connect api.github.com:443');

  const bashSpan = spans.find((s) => s.name === 'execute_tool Bash');
  assert.equal(bashSpan.events.some((e) => e.name === 'runtime.network'), true);

  const failedToolSpan = spans.find((s) => s.name === 'execute_tool mcp__fetch');
  assert.equal(failedToolSpan.status.code, 2);
});
