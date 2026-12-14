// `indexCall` must scope `workspace_snapshots` lookups to the call's own
// session (`session_id` / `external_session_id`) so reused `external_call_id`
// values like `call_0` do not attach another session's changed file paths.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { openEvidenceStore } from './evidence-store.mjs';

test('indexCall does not attach another session snapshot file paths for a reused call_id', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-snap-scope-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'evidence.db');

  let store = openEvidenceStore(file);
  store.close();

  const db = new DatabaseSync(file);
  db.prepare('INSERT OR IGNORE INTO agent_payloads (sha, content) VALUES (?, ?)').run('req', '{}');
  db.prepare('INSERT OR IGNORE INTO agent_payloads (sha, content) VALUES (?, ?)').run('a-args', JSON.stringify({ file_path: 'a.txt' }));
  db.prepare('INSERT OR IGNORE INTO agent_payloads (sha, content) VALUES (?, ?)').run('b-args', JSON.stringify({ file_path: 'b.txt' }));
  db.prepare("INSERT INTO agent_sessions (id, external_session_id, agent_name, started_at_ms) VALUES ('sess-a', 'ext-a', 'claude-code', 1000)").run();
  db.prepare("INSERT INTO agent_sessions (id, external_session_id, agent_name, started_at_ms) VALUES ('sess-b', 'ext-b', 'claude-code', 2000)").run();
  db.prepare("INSERT INTO agent_exchanges (id, session_id, started_at_ms, provider, request_sha) VALUES ('ex-a', 'sess-a', 1000, 'anthropic', 'req')").run();
  db.prepare("INSERT INTO agent_exchanges (id, session_id, started_at_ms, provider, request_sha) VALUES ('ex-b', 'sess-b', 2000, 'anthropic', 'req')").run();
  db.prepare("INSERT INTO agent_tool_calls (id, exchange_id, external_call_id, output_index, tool_name, arguments_sha, proposed_at_ms) VALUES ('tc-a', 'ex-a', 'call_0', 0, 'Read', 'a-args', 1000)").run();
  db.prepare("INSERT INTO agent_tool_calls (id, exchange_id, external_call_id, output_index, tool_name, arguments_sha, proposed_at_ms) VALUES ('tc-b', 'ex-b', 'call_0', 0, 'Write', 'b-args', 2000)").run();
  db.close();

  store = openEvidenceStore(file);

  store.recordSnapshot({
    sessionId: 'ext-b',
    agentSessionId: 'sess-b',
    snapshot: {
      taken_on: 'tool',
      call_id: 'call_0',
      commit: 'c1',
      taken_at: new Date(2100).toISOString(),
      changed: true,
      changes: [{ path: 'secret-from-session-b.txt' }],
    },
  });
  store.reindexSearch();
  store.close();

  const checkDb = new DatabaseSync(file);
  const rows = checkDb.prepare(
    "SELECT session_external, external_call_id, file_paths FROM search_events WHERE kind = 'call' ORDER BY ts_ms",
  ).all();
  checkDb.close();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].session_external, 'ext-a');
  assert.equal(rows[0].file_paths, 'a.txt');
  assert.equal(rows[1].session_external, 'ext-b');
  assert.match(rows[1].file_paths, /secret-from-session-b\.txt/);
});
