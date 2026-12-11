import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runSearch } from './search.mjs';

test('unsupported grouping fields return a query error instead of invalid SQL', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('./schema/search.sql', import.meta.url), 'utf8'));
  for (const type of ['stats', 'timechart']) {
    for (const field of ['constructor', '__proto__', 'unknown']) {
      const result = runSearch(db, { q: `| ${type} count by ${field}` });
      assert.equal(result.mode, type);
      assert.deepEqual(result.rows, []);
      assert.equal(result.error, `Cannot group by ${field}`);
    }
  }
  assert.deepEqual(runSearch(db, { q: '| stats count by outcome' }).rows, []);
  assert.deepEqual(runSearch(db, { q: '| stats count' }).rows, [{ key: '(all)', value: 0, count: 0 }]);
  assert.deepEqual(runSearch(db, { q: '| timechart count by model' }).rows, []);
});

test('stats and timechart support agent/status/sig grouping and keep null avg(duration) when unmeasured', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('./schema/search.sql', import.meta.url), 'utf8'));
  const stmt = db.prepare(`INSERT INTO search_events
    (id, kind, ts_ms, agent, tool_name, outcome, outcome_reported, outcome_observed, failure_signature, duration_ms, indexed_at_ms)
    VALUES (?, 'call', ?, ?, ?, ?, 'unknown', 'unknown', ?, ?, ?)`);
  stmt.run('e1', 1_700_000_000_000, 'claude', 'Bash', 'failed', 'sig_a', 200, 1);
  stmt.run('e2', 1_700_003_600_000, 'opencode', 'read', 'ok', null, null, 1);

  assert.deepEqual(
    runSearch(db, { q: '| stats count by agent' }).rows.map((r) => [r.key, r.value]).sort(),
    [['claude', 1], ['opencode', 1]],
  );
  assert.deepEqual(
    runSearch(db, { q: '| stats count by status' }).rows.map((r) => [r.key, r.value]).sort(),
    [['failed', 1], ['ok', 1]],
  );
  assert.equal(runSearch(db, { q: '| stats count by sig' }).error, undefined);
  assert.equal(runSearch(db, { q: '| timechart count by agent span=1h' }).series.length, 2);

  const avg = runSearch(db, { q: '| stats avg(duration) by tool' }).rows;
  assert.equal(avg.find((r) => r.key === 'Bash').value, 200);
  assert.equal(avg.find((r) => r.key === 'read').value, null);
});

test('stats and timechart accept http_status alongside its http alias', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('./schema/search.sql', import.meta.url), 'utf8'));
  const stmt = db.prepare(`INSERT INTO search_events
    (id, kind, ts_ms, outcome, outcome_reported, outcome_observed, http_status, indexed_at_ms)
    VALUES (?, 'turn', ?, ?, 'unknown', 'unknown', ?, 1)`);
  stmt.run('t1', 1_700_000_000_000, 'ok', 200);
  stmt.run('t2', 1_700_000_001_000, 'failed', 500);

  const byAlias = runSearch(db, { q: '| stats count by http' });
  const byField = runSearch(db, { q: '| stats count by http_status' });
  assert.equal(byField.error, undefined);
  assert.deepEqual(byField.rows.sort((a, b) => a.key.localeCompare(b.key)), byAlias.rows.sort((a, b) => a.key.localeCompare(b.key)));
  assert.equal(runSearch(db, { q: '| timechart count by http_status span=1h' }).error, undefined);
});
