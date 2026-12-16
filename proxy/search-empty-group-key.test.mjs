import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runSearch } from './search.mjs';

const SCHEMA = readFileSync(new URL('./schema/search.sql', import.meta.url), 'utf8');

test('stats and timechart collapse empty-string and NULL group keys into (none)', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  const insert = db.prepare(`
    INSERT INTO search_events (id, session_id, kind, ts_ms, indexed_at_ms, outcome, outcome_reported, outcome_observed, tool_name, command_text)
    VALUES (?, 's1', 'turn', ?, 1000, 'ok', 'ok', 'unknown', ?, ?)
  `);
  insert.run('e1', 1_000, '', '');
  insert.run('e2', 2_000, null, null);
  insert.run('e3', 3_000, 'Bash', 'git status');

  const statsCmd = runSearch(db, { q: '| stats count by command' });
  assert.deepEqual(statsCmd.rows, [
    { key: '(none)', value: 2, count: 2 },
    { key: 'git', value: 1, count: 1 },
  ]);

  const statsTool = runSearch(db, { q: '| stats count by tool' });
  assert.deepEqual(statsTool.rows, [
    { key: '(none)', value: 2, count: 2 },
    { key: 'Bash', value: 1, count: 1 },
  ]);

  const tcCmd = runSearch(db, { q: '| timechart count by command span=1d' });
  assert.deepEqual(tcCmd.series, ['(none)', 'git']);
  assert.equal(tcCmd.rows[0].s0, 2);
  assert.equal(tcCmd.rows[0].s1, 1);
});
