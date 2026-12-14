import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTraceMarkdown } from '../src/export.mjs';
import { formatTraceHtml } from '../src/export-html.mjs';

test('Markdown and HTML exports include and label firewall-refused egress_refused destinations', () => {
  const trace = {
    id: 'trace-egress-refused',
    provider: 'openai',
    model: 'gpt-4o',
    status: 'completed',
    startedAt: '2026-12-01T00:00:00.000Z',
    endedAt: '2026-12-01T00:00:01.000Z',
    events: [],
    requests: [],
    callVerifications: [
      {
        call_id: 'call-1',
        name: 'Bash',
        kind: 'command',
        status: 'failed',
        exit_code: 7,
        network: ['api.github.com:443'],
        egress_refused: ['evil.test:443'],
      },
    ],
  };

  const md = formatTraceMarkdown(trace);
  assert.match(md, /## Network destinations/);
  assert.match(md, /`evil\.test:443` — \*\*refused by egress policy\*\*/);
  assert.match(md, /`api\.github\.com:443`(?:\n|$)/);

  const html = formatTraceHtml(trace);
  assert.match(html, /<code>evil\.test:443<\/code> <span class="badge bad">refused<\/span>/);
  assert.match(html, /<code>api\.github\.com:443<\/code><\/li>/);
});
