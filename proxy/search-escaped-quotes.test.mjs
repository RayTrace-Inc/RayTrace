import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openEvidenceStore } from './evidence-store.mjs';
import { parseSearchQuery, runSearch } from './search.mjs';

test('parses escaped quotes inside phrases and quoted filters without splitting or false errors', (t) => {
  const phrase = parseSearchQuery('"hello \\"world\\""');
  assert.deepEqual(phrase.errors, []);
  assert.deepEqual(phrase.rejections, []);
  assert.deepEqual(phrase.text, [{ value: 'hello "world"', phrase: true, prefix: false, negated: false }]);

  const piped = parseSearchQuery('"a\\" | b" | stats count');
  assert.deepEqual(piped.errors, []);
  assert.deepEqual(piped.text, [{ value: 'a" | b', phrase: true, prefix: false, negated: false }]);
  assert.equal(piped.pipe?.type, 'stats');

  const quotedFilter = parseSearchQuery('tool:"echo\\"tool"');
  assert.deepEqual(quotedFilter.errors, []);
  assert.deepEqual(quotedFilter.filters, [{ field: 'tool', value: 'echo"tool', negated: false }]);

  const unclosedEscaped = parseSearchQuery('"hello \\"');
  assert.match(unclosedEscaped.rejections.join(' '), /unterminated/i);
  const unclosedFilter = parseSearchQuery('-tool:"Bash\\"');
  assert.match(unclosedFilter.rejections.join(' '), /unterminated/i);

  const escapedBackslash = parseSearchQuery('"C:\\\\" | stats count');
  assert.deepEqual(escapedBackslash.errors, []);
  assert.deepEqual(escapedBackslash.text, [{ value: 'C:\\', phrase: true, prefix: false, negated: false }]);
  assert.equal(escapedBackslash.pipe?.type, 'stats');

  const home = mkdtempSync(join(tmpdir(), 'raytrace-search-escaped-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = openEvidenceStore(join(home, 'evidence.db'));
  t.after(() => store.close());
  store.recordExchange({
    event_type: 'model.exchange',
    span_id: 'ex1',
    trace_id: 'ex1',
    session_id: 'demo',
    provider: 'openai',
    route: '/v1/responses',
    method: 'POST',
    timestamp: '2026-12-01T00:00:00Z',
    completed_at: '2026-12-01T00:00:01Z',
    request: { headers: {}, payload: { model: 'test', input: [{ role: 'user', content: 'Say "hello world" now' }] } },
    response: { status: 200, headers: {}, payload: { output: [{ type: 'function_call', name: 'Bash', call_id: 'c1', arguments: '{"command":"echo \\"hello world\\""}' }] } },
  });

  const hit = runSearch(store.db, { q: '"echo \\"hello"' });
  assert.deepEqual(hit.errors, []);
  assert.equal(hit.total, 1);

  const rejected = runSearch(store.db, { q: '"hello \\"' });
  assert.equal(rejected.total, 0);
  assert.match(rejected.errors.join(' '), /unterminated/i);
});
