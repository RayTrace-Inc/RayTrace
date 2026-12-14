// `facet` and `facetFromMatches` must filter out `NULL` and `''` in SQL before
// applying `LIMIT`, so high-count NULL/empty groups do not steal top-N facet slots.

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { runSearch } from './search.mjs';

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE search_events (
    id INTEGER PRIMARY KEY, ts_ms INTEGER, kind TEXT, outcome TEXT,
    outcome_reported TEXT, outcome_observed TEXT, reported_check TEXT,
    tool_name TEXT, model TEXT, category TEXT, provider TEXT, agent TEXT,
    exit_code INTEGER, http_status INTEGER, file_paths TEXT,
    failure_signature TEXT, signature_label TEXT, session_id TEXT,
    session_external TEXT, turn_id TEXT, external_call_id TEXT,
    command_text TEXT, duration_ms INTEGER, prompt_text TEXT,
    args_text TEXT, result_text TEXT, error_text TEXT
  );`);
  db.exec(`CREATE VIRTUAL TABLE search_fts USING fts5(
    prompt_text, args_text, result_text, error_text,
    content=search_events, content_rowid=id
  );`);
  return db;
}

test('facets return full top-N values (including 0) when NULL and empty groups exist', () => {
  const db = makeDb();
  for (let i = 0; i < 20; i += 1) {
    db.exec(`INSERT INTO search_events (ts_ms, kind, outcome, tool_name, exit_code) VALUES (${1000 + i}, 'turn', 'ok', NULL, NULL)`);
  }
  for (let i = 0; i < 15; i += 1) {
    db.exec(`INSERT INTO search_events (ts_ms, kind, outcome, tool_name, exit_code) VALUES (${1500 + i}, 'call', 'ok', '', NULL)`);
  }
  for (let c = 0; c < 10; c += 1) {
    db.exec(`INSERT INTO search_events (ts_ms, kind, outcome, tool_name, exit_code) VALUES (${2000 + c}, 'call', 'ok', 't${c}', ${c})`);
  }

  const res = runSearch(db, { q: '' });
  assert.equal(res.facets.exit_code.length, 10);
  assert.ok(res.facets.exit_code.some((f) => f.value === '0'), 'exit_code 0 must be kept');
  assert.equal(res.facets.tool.length, 10);

  // Also test the facet() path when the query filters on a facet field (e.g. exit_code:0).
  const scoped = runSearch(db, { q: 'exit_code:0' });
  assert.equal(scoped.facets.exit_code.length, 10);
});
