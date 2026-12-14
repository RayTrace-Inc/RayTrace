import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { openEvidenceStore } from './evidence-store.mjs';
import { parseSearchQuery, runSearch } from './search.mjs';

const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
test('unfinished quoted filters and phrases are rejected, including negations', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-search-quote-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = openEvidenceStore(join(home, 'evidence.db'));
  t.after(() => store.close());
  store.recordExchange({ event_type: 'model.exchange', span_id: 'ex1', trace_id: 'ex1', session_id: 'demo', provider: 'openai', route: '/v1/responses', method: 'POST', timestamp: '2026-12-01T00:00:00Z', completed_at: '2026-12-01T00:00:01Z', request: { headers: {}, payload: { model: 'test', input: [{ role: 'user', content: 'Run checks' }] } }, response: { status: 200, headers: {}, payload: { output: [{ type: 'function_call', name: 'Bash', call_id: 'c1', arguments: '{"command":"echo hi"}' }] } } });
  for (const q of ['-tool:"Bash', 'tool:"Bash', '"hello world', '-"hello world']) {
    assert.match(parseSearchQuery(q).rejections.join(' '), /unterminated/i);
    const result = runSearch(store.db, { q });
    assert.equal(result.total, 0);
    assert.match(result.errors.join(' '), /unterminated/i);
  }
  const run = spawnSync(process.execPath, [cli, 'search', '--', '-tool:"Bash'], { encoding: 'utf8', env: { ...process.env, RAYTRACE_HOME: home } });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stderr, /unterminated/i);
  assert.equal(parseSearchQuery('tool:"Bash" | stats count').rejections.length, 0);
});
