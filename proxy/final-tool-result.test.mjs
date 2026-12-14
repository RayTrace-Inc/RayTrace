import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openEvidenceStore } from './evidence-store.mjs';

const p = { role: 'user', content: 'Edit file' };
const c = { type: 'function_call', call_id: 'c1', name: 'Write', arguments: '{"path":"a.txt"}' };
const partial = { type: 'function_call_output', call_id: 'c1', status: 'in_progress', output: 'working' };
const final = { type: 'function_call_output', call_id: 'c1', status: 'completed', output: 'updated' };
const exchange = (i, input, output, session = 'demo') => ({ event_type: 'model.exchange', span_id: `ex${i}-${session}`, trace_id: 'demo', session_id: session, provider: 'openai', route: '/v1/responses', method: 'POST', timestamp: `2026-12-01T00:00:0${i}Z`, completed_at: `2026-12-01T00:00:0${i}Z`, request: { headers: {}, payload: { model: 'test', input } }, response: { status: 200, headers: {}, payload: { output } } });
const setup = (t) => {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-final-tool-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, s: openEvidenceStore(join(home, 'evidence.db')) };
};

test('scoped final hook result replaces progress but settled and other-session calls remain protected', (t) => {
  const { s } = setup(t); t.after(() => s.close());
  s.recordExchange(exchange(1, [p], [c]));
  assert.ok(s.recordToolResult('c1', partial, { sessionId: 'demo' }));
  assert.equal(s.recordToolResult('c1', final, { sessionId: 'other' }), null);
  assert.equal(s.recordToolResult('c1', { ...partial, output: 'later progress' }, { sessionId: 'demo' }), null);
  assert.ok(s.recordToolResult('c1', final, { sessionId: 'demo' }));
  assert.equal(s.toolCallResult('c1', { sessionId: 'demo' }).output, 'updated');
  assert.equal(s.recordToolResult('c1', { ...final, output: 'overwrite' }, { sessionId: 'demo' }), null);
  assert.equal(s.toolCallResult('c1', { sessionId: 'demo' }).output, 'updated');
});

test('captured final results replace progress in storage and the local export', (t) => {
  const { home, s } = setup(t);
  s.recordExchange(exchange(1, [p], [c]));
  s.recordExchange(exchange(2, [p, c, partial], [{ type: 'message', content: 'Waiting' }]));
  s.recordExchange(exchange(3, [p, c, final], [{ type: 'message', content: 'Done' }]));
  assert.equal(s.toolCallResult('c1', { exchangeId: 'ex1-demo' }).output, 'updated');
  const id = s.db.prepare('select id from agent_turns order by sequence_number limit 1').get().id;
  s.close();
  const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [cli, 'export', id, '--format', 'json'], { encoding: 'utf8', env: { ...process.env, RAYTRACE_HOME: home } });
  assert.equal(run.status, 0, run.stderr);
  const trace = JSON.parse(run.stdout).trace;
  const events = trace.events.filter((event) => event.title.startsWith('Tool result:'));
  assert.deepEqual(events.map((event) => event.raw.output), ['updated']);
  assert.equal(trace.call_verifications[0].succeeded, true);
});

test('nested captured results promote progress to a terminal error', (t) => {
  const { s } = setup(t); t.after(() => s.close());
  s.recordExchange(exchange(1, [p], [c]));
  const nested = (part) => ({ role: 'user', content: [{ ...part, type: 'tool_result', tool_use_id: 'c1' }] });
  s.recordExchange(exchange(2, [p, c, nested(partial)], []));
  s.recordExchange(exchange(3, [p, c, nested({ ...final, is_error: true, output: 'failed' })], []));
  assert.equal(s.toolCallResult('c1', { exchangeId: 'ex1-demo' }).output, 'failed');
  assert.equal(s.toolCallResult('c1', { exchangeId: 'ex1-demo' }).is_error, true);
});
