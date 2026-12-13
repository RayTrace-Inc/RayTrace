// Builds a runtime.db from runtime-rows.json the same way make_python_bundle.py does.
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export const spec = JSON.parse(readFileSync(new URL('./runtime-rows.json', import.meta.url), 'utf8'));

// Python's json.dumps defaults (', ', ': ' and ASCII escapes), so the stored bodies match too.
const pyBody = (value) => JSON.stringify(value).replace(/[\u0080-\uffff]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);

export function buildDb(path, rows = spec) {
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE runtime_events (id INTEGER PRIMARY KEY AUTOINCREMENT, connection TEXT, received_ms INTEGER, container_id TEXT, kind TEXT, body TEXT)');
  db.exec('CREATE TABLE facts (id INTEGER PRIMARY KEY AUTOINCREMENT, fact_id TEXT, container_id TEXT, kind TEXT, at_ns TEXT, received_ms INTEGER, body TEXT)');
  const ev = db.prepare('INSERT INTO runtime_events(connection, received_ms, container_id, kind, body) VALUES(?,?,?,?,?)');
  for (const row of rows.runtime_events) ev.run('c1', 1, row.container_id, row.kind, pyBody(row.body));
  const fact = db.prepare('INSERT INTO facts(fact_id, container_id, kind, at_ns, received_ms, body) VALUES(?,?,?,?,?,?)');
  for (const row of rows.facts) fact.run(row.fact_id, row.container_id, row.kind, row.at_ns, 1, pyBody(row.body));
  db.close();
}
