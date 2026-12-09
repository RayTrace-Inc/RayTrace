import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callKind, nativeFileOperation } from '../proxy/tool-metadata.mjs';
import { evaluateCallFileViolations, extractToolFileTargets, parseFilePolicy } from '../src/file-policy.mjs';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { normalizeGeminiExchange } from '../proxy/gemini-adapter.mjs';
import { promptContext } from '../proxy/prompt-context.mjs';
import { readTraces } from '../proxy/trace-view.mjs';
import { formatTraceHtml } from '../src/export-html.mjs';

test('RT-BUG-038: callKind classifies OpenCode native file and agent tools without mislabeling prototype keys', () => {
  for (const name of ['read', 'write', 'edit', 'patch', 'glob', 'list', 'grep']) {
    assert.equal(callKind(name), 'file', name);
  }
  for (const name of ['webfetch', 'websearch', 'task', 'todowrite', 'todoread']) {
    assert.equal(callKind(name), 'agent', name);
  }
  assert.equal(callKind('bash'), 'command');
  assert.equal(callKind('constructor'), 'command');
});

test('RT-BUG-038: nativeFileOperation and extractToolFileTargets support OpenCode filePath and Gemini absolute_path/dir_path', () => {
  assert.deepEqual(nativeFileOperation('read', { filePath: '/workspace/src/auth.ts', offset: 10 }), {
    op: 'read',
    path: '/workspace/src/auth.ts',
    text: '/workspace/src/auth.ts, from line 10',
  });
  assert.deepEqual(nativeFileOperation('edit', { filePath: 'src/app.ts' }), {
    op: 'wrote',
    path: 'src/app.ts',
    text: 'src/app.ts',
  });
  assert.deepEqual(nativeFileOperation('grep', { pattern: 'secret', path: 'src' }), {
    op: 'listed',
    path: 'src',
    text: '"secret" in src',
  });
  assert.deepEqual(nativeFileOperation('Read', { absolute_path: '/workspace/README.md' }), {
    op: 'read',
    path: '/workspace/README.md',
    text: '/workspace/README.md',
  });

  assert.deepEqual(extractToolFileTargets('read', { filePath: '.env' }), [{ path: '.env', operation: 'read' }]);
  assert.deepEqual(extractToolFileTargets('read_file', { absolute_path: '/workspace/.env' }), [{ path: '/workspace/.env', operation: 'read' }]);
  assert.deepEqual(extractToolFileTargets('list_directory', { dir_path: '/workspace/secrets' }), [{ path: '/workspace/secrets', operation: 'access' }]);

  const policy = parseFilePolicy('version: 1\nrules:\n  - pattern: ".env"\n    action: deny\n');
  const violations = evaluateCallFileViolations({
    toolName: 'read',
    args: JSON.stringify({ filePath: '.env' }),
    filePolicy: policy,
    workspaceRoot: '/workspace',
  });
  assert.equal(violations.length, 1);
  assert.equal(violations[0].action, 'deny');
  assert.equal(violations[0].path, '/workspace/.env');
});

test('RT-BUG-038: OpenCode file/agent calls and Gemini absolute_path reads populate Context files and omit non-commands from HTML Commands table', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-oc-meta-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  store.recordExchange({
    span_id: 'oc-ex-1',
    session_id: 'rtp-' + '4'.repeat(32),
    timestamp: '2026-12-09T11:00:00.000Z',
    completed_at: '2026-12-09T11:00:01.000Z',
    provider: 'anthropic',
    route: '/v1/messages',
    request: {
      payload: {
        model: 'claude-sonnet-4-5',
        messages: [
          { role: 'user', content: 'Inspect auth' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_r', name: 'read', input: { filePath: '/workspace/src/auth.ts' } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_r', content: 'export const secretGuard = true;\nreturn secretGuard;' }] },
          { role: 'user', content: 'Summarize' },
        ],
      },
    },
    response: {
      payload: {
        id: 'msg_oc', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
        content: [
          { type: 'tool_use', id: 'tu_w', name: 'webfetch', input: { url: 'https://example.com' } },
          { type: 'text', text: 'Uses secretGuard.' },
        ],
      },
    },
  });

  const gem = normalizeGeminiExchange({
    span_id: 'gem-ex-abs',
    session_id: 'rtp-' + '5'.repeat(32),
    timestamp: '2026-12-09T11:05:00.000Z',
    completed_at: '2026-12-09T11:05:01.000Z',
    provider: 'gemini',
    route: '/v1beta/models/gemini-2.5-pro:generateContent',
    request: {
      payload: {
        contents: [
          { role: 'user', parts: [{ text: 'Check index' }] },
          { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { absolute_path: '/workspace/index.js' } } }] },
          { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { content: 'export const geminiMarker = 7;' } } }] },
          { role: 'user', parts: [{ text: 'Explain index' }] },
        ],
      },
    },
    response: { payload: { candidates: [{ content: { role: 'model', parts: [{ text: 'geminiMarker is 7.' }] } }] } },
  });
  store.recordExchange(gem);

  const traces = await readTraces(store, { includeHistory: true });
  const ocTrace = traces.find((tr) => tr.requests.some((r) => r.id === 'oc-ex-1'));
  assert.equal(ocTrace.callVerifications[0].kind, 'agent');
  assert.match(formatTraceHtml(ocTrace), /No commands were recorded\./);

  const ocCtx = promptContext({ payload: store.findExchange('oc-ex-1').payload }, 'Summarize', 'Uses secretGuard.');
  assert.equal(ocCtx.files.length, 1);
  assert.equal(ocCtx.files[0].path, '/workspace/src/auth.ts');

  const gemCtx = promptContext({ payload: store.findExchange('gem-ex-abs').payload }, 'Explain index', 'geminiMarker is 7.');
  assert.equal(gemCtx.files.length, 1);
  assert.equal(gemCtx.files[0].path, '/workspace/index.js');
});
