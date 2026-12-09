import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { normalizeGeminiExchange } from '../proxy/gemini-adapter.mjs';
import { readTraces } from '../proxy/trace-view.mjs';
import { contextItemText, contextSummaryRequest, promptContext } from '../proxy/prompt-context.mjs';

function sampleGeminiPayload() {
  return {
    systemInstruction: { parts: [{ text: 'Be concise and verify files before answering.' }] },
    tools: [{ functionDeclarations: [{ name: 'read_file' }, { name: 'run_shell_command' }] }],
    contents: [
      { role: 'user', parts: [{ text: 'Prompt 1: inspect app.js' }] },
      { role: 'model', parts: [{ thought: true, text: 'internal reasoning' }, { functionCall: { name: 'read_file', args: { file_path: 'src/app.js' } } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { content: 'export const magicTokenValue = 42;\nconsole.log(magicTokenValue);' } } }] },
      { role: 'model', parts: [{ text: 'Answer 1: app.js exports magicTokenValue.' }] },
      { role: 'user', parts: [{ text: 'Prompt 2: summarize everything' }] },
    ],
  };
}

test('RT-BUG-030: promptContext and contextItemText extract Gemini systemInstruction, tools, earlierPrompts, answers, and files', () => {
  const entry = { payload: sampleGeminiPayload() };
  const ctx = promptContext(entry, 'Prompt 2: summarize everything', 'Answer 2: magicTokenValue is 42.');

  assert.ok(ctx.prompt_index >= 0, 'prompt_index should resolve to Prompt 2');
  assert.deepEqual(ctx.earlierPrompts.map((p) => p.text), ['Prompt 1: inspect app.js']);
  assert.deepEqual(ctx.answers.map((a) => ({ when: a.when, text: a.text })), [
    { when: 'before', text: 'Answer 1: app.js exports magicTokenValue.' },
  ]);
  assert.equal(ctx.files.length, 1);
  assert.equal(ctx.files[0].path, 'src/app.js');
  assert.equal(ctx.files[0].op, 'read');
  assert.equal(ctx.files[0].lines, 2);
  assert.ok(ctx.files[0].used_later.includes('magicTokenValue'));

  const sys = ctx.internals.find((item) => item.kind === 'System prompt');
  assert.ok(sys);
  assert.match(sys.excerpt, /Be concise/);
  const tools = ctx.internals.find((item) => item.kind === 'Tools');
  assert.deepEqual(tools?.names, ['read_file', 'run_shell_command']);

  assert.equal(contextItemText(entry, 'instructions'), 'Be concise and verify files before answering.');
  assert.match(contextItemText(entry, 'tools') ?? '', /read_file/);
  assert.match(contextItemText(entry, ctx.files[0].context_index) ?? '', /magicTokenValue = 42/);
  assert.notEqual(contextSummaryRequest(ctx, 'openai/gpt-oss-120b'), null);
});

test('RT-BUG-030: promptContext works on SQLite-stored normalized Gemini exchanges including file reads and tool names', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-gem-ctx-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const entry = {
    span_id: 'ex-gem-ctx-1',
    session_id: 'rtp-' + 'a'.repeat(32),
    timestamp: '2026-12-09T10:00:00.000Z',
    completed_at: '2026-12-09T10:00:01.000Z',
    provider: 'gemini',
    route: '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
    request: { payload: sampleGeminiPayload() },
    response: {
      payload: [
        {
          candidates: [{ content: { role: 'model', parts: [{ text: 'Final Gemini answer citing magicTokenValue.' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 15 },
        },
      ],
    },
  };
  store.recordExchange(normalizeGeminiExchange(entry));

  const traces = await readTraces(store, { includeHistory: true, evidence: false });
  assert.equal(traces.length, 1);
  const stored = store.findExchange(traces[0].requests.at(-1).id);
  const ctx = promptContext({ payload: stored.payload }, traces[0].promptRaw ?? traces[0].title, traces[0].answer ?? '');

  assert.ok(ctx.prompt_index >= 0);
  assert.equal(ctx.earlierPrompts.length, 1);
  assert.equal(ctx.answers.length, 1);
  assert.equal(ctx.files.length, 1);
  assert.equal(ctx.files[0].path, 'src/app.js');
  assert.deepEqual(ctx.internals.find((i) => i.kind === 'Tools')?.names, ['read_file', 'run_shell_command']);
  assert.equal(contextItemText({ payload: stored.payload }, 'instructions'), 'Be concise and verify files before answering.');
});
