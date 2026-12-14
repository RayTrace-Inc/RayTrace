// A tool call id belongs to the agent, not to RayTrace.
//
// `call_0`, `call_1` and Gemini's synthetic ids start over in every conversation,
// so two sessions easily hold a row with the same `external_call_id`. The lookup
// behind a trace view, a Jev assessment and an exchange summary asked for the ids
// alone and let the *newest* row win for all of them:
//
//   session A: call_0 → Bash,   "rm -rf build",  result "denied"
//   session B: call_0 → Read,   "src/app.js",    result "the file"
//
// A trace view of session A then showed tool `Read`, arguments `src/app.js` and
// result "the file" for its own `call_0` — a different call, from a different
// session, with the evidence that decides `fileClaims` and `succeeded`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { openEvidenceStore } from './evidence-store.mjs';

function seeded(t) {
  const dir = mkdtempSync(join(tmpdir(), 'raytace-scope-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'evidence.db');
  const store = openEvidenceStore(file);
  store.close();

  // Fill it through a plain handle; the store opens the same file for reading.
  const db = new DatabaseSync(file);
  const payload = (sha, body) => db.prepare('INSERT OR IGNORE INTO agent_payloads (sha, content) VALUES (?, ?)').run(sha, JSON.stringify(body));
  const session = (id, external, startedAt) =>
    db.prepare('INSERT INTO agent_sessions (id, external_session_id, agent_name, started_at_ms) VALUES (?,?,?,?)').run(id, external, 'claude-code', startedAt);
  const exchange = (id, sessionId, startedAt) =>
    db.prepare('INSERT INTO agent_exchanges (id, session_id, started_at_ms, provider, request_sha) VALUES (?,?,?,?,?)').run(id, sessionId, startedAt, 'anthropic', 'req');
  const call = (id, exchangeId, external, tool, argsBody, resultBody) => {
    payload(`${id}-args`, argsBody);
    payload(`${id}-result`, resultBody);
    db.prepare(`INSERT INTO agent_tool_calls (id, exchange_id, external_call_id, output_index, tool_name, arguments_sha, reported_result_sha)
      VALUES (?,?,?,?,?,?,?)`).run(id, exchangeId, external, 0, tool, `${id}-args`, `${id}-result`);
  };
  payload('req', {});
  session('sess-a', 'external-a', 1000);
  session('sess-b', 'external-b', 5000);
  exchange('ex-a', 'sess-a', 1000);
  exchange('ex-b', 'sess-b', 5000);
  call('call-a', 'ex-a', 'call_0', 'Bash', { command: 'rm -rf build' }, { output: 'denied' });
  call('call-b', 'ex-b', 'call_0', 'Read', { file_path: 'src/app.js' }, { output: 'the file' });
  db.close();

  return openEvidenceStore(file, { readOnly: true });
}

test('a call id is read inside the session that owns it', (t) => {
  const store = seeded(t);
  t.after(() => store.close());

  const forA = store.toolCallContexts(['call_0'], { sessionId: 'external-a' });
  assert.equal(forA.get('call_0')?.tool_name, 'Bash');
  assert.deepEqual(forA.get('call_0')?.args, { command: 'rm -rf build' });
  assert.deepEqual(forA.get('call_0')?.result, { output: 'denied' });

  const forB = store.toolCallContexts(['call_0'], { sessionId: 'external-b' });
  assert.equal(forB.get('call_0')?.tool_name, 'Read');
  assert.deepEqual(forB.get('call_0')?.args, { file_path: 'src/app.js' });
});

test('the internal session id works as well as the external one', (t) => {
  const store = seeded(t);
  t.after(() => store.close());
  assert.equal(store.toolCallContexts(['call_0'], { sessionId: 'sess-a' }).get('call_0')?.tool_name, 'Bash');
});

test('no session keeps the old behaviour for callers that have none', (t) => {
  const store = seeded(t);
  t.after(() => store.close());
  // raytace-proxy asks with ids only; the newest row still wins there, which is
  // what it did before this change.
  assert.equal(store.toolCallContexts(['call_0']).get('call_0')?.tool_name, 'Read');
});

test('an id that is not in the session is not answered from another one', (t) => {
  const store = seeded(t);
  t.after(() => store.close());
  assert.equal(store.toolCallContexts(['call_0'], { sessionId: 'external-missing' }).size, 0);
});
