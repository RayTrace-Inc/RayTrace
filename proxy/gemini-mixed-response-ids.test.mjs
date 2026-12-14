import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeGeminiExchange } from './gemini-adapter.mjs';

const normalize = (responses) => normalizeGeminiExchange({ provider: 'gemini', session_id: 'demo', request: { payload: { contents: [
  { role: 'model', parts: [{ functionCall: { name: 'shell', id: 'first', args: { command: 'one' } } }, { functionCall: { name: 'shell', id: 'second', args: { command: 'two' } } }] },
  { role: 'user', parts: responses.map((response) => ({ functionResponse: { name: 'shell', ...response } })) },
] } }, response: { payload: {} } }).request.payload.input.filter((item) => item.type === 'function_call_output');

test('mixed explicit and implicit Gemini responses consume the matching call once', () => {
  for (const [responses, expected] of [
    [[{ id: 'first', response: 'one' }, { response: 'two' }], ['first', 'second']],
    [[{ id: 'second', response: 'two' }, { response: 'one' }], ['second', 'first']],
    [[{ response: 'one' }, { id: 'second', response: 'two' }], ['first', 'second']],
    [[{ id: 'unrelated', response: 'x' }, { response: 'one' }], ['unrelated', 'first']],
  ]) assert.deepEqual(normalize(responses).map((item) => item.call_id), expected);
});

test('local export retains both tool results for mixed IDs', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const { openEvidenceStore } = await import('./evidence-store.mjs');
  const home = mkdtempSync(join(tmpdir(), 'raytrace-gemini-ids-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const s = openEvidenceStore(join(home, 'evidence.db'));
  const p = { role: 'user', parts: [{ text: 'Run commands' }] };
  const c = { role: 'model', parts: [{ functionCall: { name: 'shell', id: 'first', args: { command: 'one' } } }, { functionCall: { name: 'shell', id: 'second', args: { command: 'two' } } }] };
  const r = { role: 'user', parts: [{ functionResponse: { name: 'shell', id: 'first', response: { result: 'one' } } }, { functionResponse: { name: 'shell', response: { result: 'two' } } }] };
  for (const [i, contents, candidates] of [[1, [p], [{ content: c }]], [2, [p, c, r], [{ content: { role: 'model', parts: [{ text: 'Done' }] } }]]]) {
    s.recordExchange({ event_type: 'model.exchange', span_id: `ex${i}`, trace_id: 'demo', session_id: 'demo', provider: 'gemini', route: '/v1/models/gemini:generateContent', method: 'POST', timestamp: '2026-12-01T00:00:00Z', completed_at: '2026-12-01T00:00:01Z', request: { headers: {}, payload: { contents } }, response: { status: 200, headers: {}, payload: { candidates } } });
  }
  const id = s.db.prepare('select id from agent_turns limit 1').get().id;
  s.close();
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url)), 'export', id, '--format', 'json'], { encoding: 'utf8', env: { ...process.env, RAYTRACE_HOME: home } });
  assert.equal(run.status, 0, run.stderr);
  const events = JSON.parse(run.stdout).trace.events.filter((e) => e.title.startsWith('Tool result:'));
  assert.deepEqual(events.map((e) => [e.raw.call_id, JSON.parse(e.raw.output).result]), [['first', 'one'], ['second', 'two']]);
});
