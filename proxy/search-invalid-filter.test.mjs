// A query the parser rejects must not be answered.
//
// The parser drops an invalid filter from the clause list rather than keeping a
// placeholder. Running the rest of the query therefore *widens* it instead of
// narrowing it, and every one of these returned the whole database while the
// caller was told the query was invalid:
//
//   -outcome:fail    the filter was dropped, so nothing was negated
//   -kind:calls      same
//   -foo:bar         kept as the free text `foo:bar`; no event holds it, so its
//                    negation matched every row
//   -tool:           became an equality on the empty string
//   -""              an empty term, whose negation matched everything
//
// A rejected *pipe* is different and keeps its documented fallback: the pipe is
// dropped and the plain events result comes back with the error attached. That
// is covered by proxy/search-timechart-span.test.mjs, which this must not break.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { parseSearchQuery, runSearch } from './search.mjs';

function seeded() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./schema/search.sql', import.meta.url), 'utf8'));
  const base = { session_id: 's1', indexed_at_ms: 1, outcome_reported: 'unknown', outcome_observed: 'unknown' };
  const insert = (row) => {
    const keys = Object.keys(row);
    db.prepare(`INSERT INTO search_events (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
      .run(...keys.map((key) => row[key]));
  };
  insert({ ...base, id: 'call:1', kind: 'call', ts_ms: 1000, tool_name: 'Bash', outcome: 'failed', command_text: 'npm test' });
  insert({ ...base, id: 'call:2', kind: 'call', ts_ms: 2000, tool_name: 'Read', outcome: 'ok', command_text: 'cat a' });
  insert({ ...base, id: 'turn:1', kind: 'turn', ts_ms: 3000, tool_name: null, outcome: 'ok' });
  return db;
}

// Rejected: a known field with a bad or empty value, an empty term, and a
// *negated* unknown field. The last one is the subtle case -- running the rest
// of `-foo:bar` would widen the result, which is exactly the bug.
const INVALID = ['-outcome:fail', '-kind:calls', '-tool:', '-""', 'tool:', 'outcome:fail', '-foo:bar', '-localhost:3000'];
// A negated unknown field written as a phrase is an explicit text exclusion, so
// it narrows instead of being rejected.
const TEXT_EXCLUSIONS = ['-"localhost:3000"'];

test('an invalid filter or term matches nothing instead of everything', (t) => {
  const db = seeded();
  t.after(() => db.close());
  for (const q of INVALID) {
    const result = runSearch(db, { q });
    assert.equal(result.hits.length, 0, `${q} returned ${result.hits.length} hits`);
    assert.equal(result.total, 0, `${q} reported total ${result.total}`);
    assert.ok(result.errors.length > 0, `${q} reported no error`);
  }
});

test('a quoted exclusion narrows instead of widening the result', (t) => {
  const db = seeded();
  t.after(() => db.close());
  // `-"localhost:3000"` is the explicit phrase form: a text exclusion, not a
  // field. It must narrow, and it must not be rejected.
  for (const q of TEXT_EXCLUSIONS) {
    const result = runSearch(db, { q });
    // The seeded events hold no `localhost:3000`, so excluding the phrase keeps
    // all three and excludes none -- the point is that it is not rejected.
    assert.equal(result.total, 3, `${q} was not answered as text`);
    assert.equal(result.rejections?.length ?? 0, 0);
  }
});

test('the invalid query still returns the shape the UI reads', (t) => {
  const db = seeded();
  t.after(() => db.close());
  const result = runSearch(db, { q: '-outcome:fail', limit: 10, offset: 5 });
  assert.equal(result.mode, 'events');
  assert.equal(result.limit, 10);
  assert.equal(result.offset, 5);
  assert.deepEqual(result.summary, { total: 0, failed: 0, mismatched: 0, http_errors: 0 });
  assert.deepEqual(result.facets, { outcome: [], tool: [], model: [], category: [], exit_code: [] });
  assert.deepEqual(result.histogram, []);
});

test('the positive form and the valid negation still answer', (t) => {
  const db = seeded();
  t.after(() => db.close());
  // A query that parses is untouched.
  assert.equal(runSearch(db, { q: 'outcome:failed' }).hits.length, 1);
  assert.equal(runSearch(db, { q: '-tool:Bash' }).hits.length, 2);
  assert.equal(runSearch(db, { q: '' }).hits.length, 3);
});

test('a rejected pipe keeps its fallback to events mode', (t) => {
  const db = seeded();
  t.after(() => db.close());
  for (const span of ['0m', `${'9'.repeat(400)}d`]) {
    const result = runSearch(db, { q: `failed | timechart count span=${span}` });
    assert.equal(result.mode, 'events');
    // `failed` still applies: 1 of the 3 seeded events is a failed call.
    assert.equal(result.total, 1, `span=${span} should still answer`);
    assert.equal(result.errors.length, 1);
  }
});

test('the parser reports the pipe errors separately from the rest', () => {
  const pipe = parseSearchQuery('failed | timechart count span=0m');
  assert.equal(pipe.pipe, null);
  assert.equal(pipe.pipeErrors.length, 1);
  assert.equal(pipe.errors.length, 1);
  const filter = parseSearchQuery('-outcome:fail');
  assert.equal(filter.pipeErrors.length, 0);
  assert.equal(filter.errors.length, 1);
});

test('an ordinary colon in a search term still finds the event', () => {
  // Review case, and the one that matters most: `main` searches these as text.
  // `localhost:3000`, `TypeError:` and `node:fs` are ordinary things to look for
  // in agent runs, and each carries an `Unknown field` warning without being a
  // rejected query. Blocking on the warning would trade one bug for a more
  // visible one.
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./schema/search.sql', import.meta.url), 'utf8'));
  const insert = db.prepare(`INSERT INTO search_events
    (id, kind, ts_ms, outcome, outcome_reported, outcome_observed, indexed_at_ms, tool_name, command_text)
    VALUES (?, 'call', ?, 'ok', 'unknown', 'unknown', 1, 'Bash', ?)`);
  insert.run('localhost', 1000, 'curl http://localhost:3000/health');
  insert.run('typerror', 2000, 'TypeError: undefined is not a function');
  insert.run('nodefs', 3000, 'node:fs');
  try {
    for (const [q, id] of [['localhost:3000', 'localhost'], ['TypeError:', 'typerror'], ['node:fs', 'nodefs']]) {
      const result = runSearch(db, { q });
      assert.equal(result.total, 1, `stopped finding the event for: ${q}`);
      assert.equal(result.hits[0]?.id ?? result.hits[0]?.call_id, id, `wrong hit for: ${q}`);
      assert.match(result.errors.join(' '), /Unknown field/, `lost the warning for: ${q}`);
    }
    // A negated unknown field fails closed rather than widening the result;
    // a quoted exclusion like `-"localhost:3000"` narrows as free text.
    assert.equal(runSearch(db, { q: '-localhost:3000' }).total, 0);
    assert.equal(runSearch(db, { q: '-"localhost:3000"' }).total, 2);
  } finally {
    db.close();
  }
});

test('a positive unknown field keeps searching as free text with its warning', () => {
  const parsed = parseSearchQuery('foo:bar');
  assert.match(parsed.errors.join(' '), /Unknown field: foo/);
  assert.equal(parsed.rejections.length, 0);
  assert.equal(parsed.filters.length, 0);

  const db = seeded();
  db.prepare(`INSERT INTO search_events
    (id, kind, ts_ms, outcome, outcome_reported, outcome_observed, indexed_at_ms, tool_name, command_text)
    VALUES ('call:3', 'call', 4000, 'ok', 'unknown', 'unknown', 1, 'Bash', 'echo foo:bar')`).run();
  try {
    const result = runSearch(db, { q: 'foo:bar' });
    assert.equal(result.total, 1);
    assert.equal(result.hits.length, 1);
    assert.match(result.errors.join(' '), /Unknown field: foo/);
  } finally {
    db.close();
  }
});

test('a rejected filter is not answered through a pipe either', () => {
  // Review case. The pipe branch returned before the guard, so a pipe hid the
  // rejection: `foo:bar | stats count` counted every row in the database.
  const db = seeded();
  try {
    for (const q of ['-outcome:fail | stats count', '-kind:calls | stats count', 'tool: | stats count', '-"" | stats count']) {
      const result = runSearch(db, { q });
      // A rejected query that carries a pipe answers with that pipe's own empty
      // shape, so a caller rendering a chart is not handed an events result.
      assert.equal(result.mode, 'stats', `wrong shape for: ${q}`);
      assert.deepEqual(result.rows, [], `counted rows for a rejected query: ${q}`);
      assert.ok(result.errors.length > 0, `reported nothing for: ${q}`);
    }
  } finally {
    db.close();
  }
});

test('a valid pipe and a valid filter still reach the pipe', () => {
  // The guard must not swallow the pipe when the filters are fine.
  const db = seeded();
  try {
    const piped = runSearch(db, { q: 'outcome:failed | stats count' });
    assert.equal(piped.mode, 'stats');
    assert.equal(piped.rows[0].value, 1);
    const plain = runSearch(db, { q: 'outcome:failed' });
    assert.equal(plain.mode, 'events');
    assert.equal(plain.total, 1);
  } finally {
    db.close();
  }
});
