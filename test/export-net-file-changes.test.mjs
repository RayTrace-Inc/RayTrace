import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTraceMarkdown } from '../src/export.mjs';
import { formatTraceHtml } from '../src/export-html.mjs';

test('formatTraceMarkdown and formatTraceHtml aggregate net file changes across snapshots', () => {
  const trace = {
    id: 'tr_net_export',
    title: 'Create config module and clean up temp helper',
    model: 'claude-sonnet-4-5',
    status: 'completed',
    answer: 'Done.',
    events: [],
    callVerifications: [
      {
        call_id: 'c1',
        name: 'Write',
        kind: 'file',
        proposed: 'src/new.js',
        snapshot: {
          commit: 's1',
          parent: null,
          changed: true,
          changes: [
            { path: 'src/new.js', status: 'A', added: 50, removed: 0 },
            { path: 'tmp.txt', status: 'A', added: 10, removed: 0 },
          ],
        },
      },
      {
        call_id: 'c2',
        name: 'Edit',
        kind: 'file',
        proposed: 'src/new.js',
        snapshot: {
          commit: 's2',
          parent: 's1',
          changed: true,
          changes: [{ path: 'src/new.js', status: 'M', added: 2, removed: 1 }],
        },
      },
      {
        call_id: 'c3',
        name: 'Bash',
        kind: 'command',
        proposed: 'rm tmp.txt',
        snapshot: {
          commit: 's3',
          parent: 's2',
          changed: true,
          changes: [{ path: 'tmp.txt', status: 'D', added: 0, removed: 10 }],
        },
      },
    ],
  };

  const md = formatTraceMarkdown(trace);
  assert.match(md, /`src\/new\.js` — added · \+51 −0/);
  assert.doesNotMatch(md, /`tmp\.txt`/);

  const html = formatTraceHtml(trace);
  assert.match(html, /<td><code>src\/new\.js<\/code><\/td><td>added<\/td><td><span class="add">\+51<\/span> <span class="del">−0<\/span><\/td>/);
  assert.doesNotMatch(html, /<code>tmp\.txt<\/code>/);
});
