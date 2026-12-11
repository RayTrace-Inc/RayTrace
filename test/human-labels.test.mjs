import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { exportDatasetCommand } from '../src/dataset-export.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const freePort = () => new Promise((resolve) => {
  const server = createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
});

// One exchange with one Bash call, the way the proxy records it, and the turn
// id the evidence store assigned (a label is keyed by that, not by span_id).
function seed(dbPath, { callId = 'c_one' } = {}) {
  const store = openEvidenceStore(dbPath), ts = Date.now(), sid = 'rtp-' + 'a1b2c3d4'.repeat(4);
  store.recordExchange({
    event_type: 'model.exchange', span_id: 'ex_1', trace_id: 'turn_seed', session_id: sid,
    session_started_at: new Date(ts).toISOString(), provider: 'anthropic', route: '/v1/messages', method: 'POST',
    timestamp: new Date(ts).toISOString(), completed_at: new Date(ts + 400).toISOString(),
    metrics: { input_tokens: 10, output_tokens: 20 },
    request: { headers: {}, bytes: 50, sha256: 'r1', payload: { model: 'claude-sonnet-4', input: [{ role: 'user', content: 'run' }] } },
    response: { status: 200, headers: {}, bytes: 100, sha256: 's1',
      payload: { output: [{ type: 'function_call', call_id: callId, name: 'Bash', arguments: JSON.stringify({ command: 'npm test' }) }] } },
  });
  const turnId = store.db.prepare('SELECT turn_id FROM agent_exchanges WHERE id = ?').get('ex_1').turn_id;
  store.close();
  return turnId;
}

test('a label is one row per trace, replaces on relabel, and only accepts a call of that trace as the first bad step', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-label-store-'));
  let store;
  t.after(() => { try { store?.close(); } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } });
  const dbPath = join(dir, 'evidence.db'), turnId = seed(dbPath);
  store = openEvidenceStore(dbPath);

  assert.equal(store.humanLabelForTrace(turnId), null);
  const first = store.recordHumanLabel(turnId, { correct: false, firstBadStep: 'c_one', reason: 'ran the wrong suite' });
  assert.equal(first.correct, false);
  assert.equal(first.firstBadStep, 'c_one');
  assert.equal(first.reason, 'ran the wrong suite');

  owner(turnId, store.humanLabelForTrace(turnId), 'the second label must replace the first');
  const second = store.recordHumanLabel(turnId, { correct: true, firstBadStep: null, reason: null });
  assert.equal(second.correct, true);
  assert.equal(second.firstBadStep, null);
  assert.equal(second.reason, null);
  assert.equal(store.humanLabels().length, 1);

  // A typo must not turn into a label that can never be joined back to a step.
  assert.throws(() => store.recordHumanLabel(turnId, { correct: false, firstBadStep: 'c_typo' }),
    /not part of trace/);
  assert.equal(store.humanLabelForTrace(turnId).firstBadStep, null);

  assert.equal(store.clearHumanLabel(turnId), 1);
  assert.equal(store.humanLabelForTrace(turnId), null);
  assert.equal(store.clearHumanLabel(turnId), 0);
});

function owner(traceId, label, message) {
  assert.equal(label.traceId, traceId, message);
}

test('the exported dataset carries the human labels instead of nulls, and still writes nulls for unlabelled traces', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-label-export-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'evidence.db'), turnId = seed(dbPath);
  const store = openEvidenceStore(dbPath);
  store.recordHumanLabel(turnId, { correct: false, firstBadStep: 'c_one', reason: 'ran the wrong suite' });
  store.close();

  const outPath = join(dir, 'out.jsonl');
  await exportDatasetCommand({ output: outPath }, { dbPath, env: {} });
  const records = readFileSync(outPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].human_labels, { correct: false, first_bad_step: 'c_one', reason: 'ran the wrong suite' });

  const unlabelled = join(dir, 'unlabelled.jsonl');
  await exportDatasetCommand({ output: unlabelled }, { dbPath, env: {}, humanLabels: [] });
  const [plain] = readFileSync(unlabelled, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(plain.human_labels, { correct: null, first_bad_step: null, reason: null });
});

// The labeling view speaks to these two endpoints, so they are checked against
// a real proxy rather than a mock. The proxy is run the way `raytrace start`
// runs it (RAYTACE_DATA_DIR, then its own port from config.env).
test('GET/POST/DELETE /raytace/traces/:id/label round-trip through the running proxy', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-label-api-'));
  let proxy;
  t.after(async () => {
    try {
      proxy?.kill('SIGKILL');
      if (proxy) await Promise.race([new Promise((resolve) => proxy.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 5000))]);
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  });
  const turnId = seed(join(dir, 'evidence.db'));
  writeFileSync(join(dir, 'events.jsonl'), '');
  const port = await freePort();
  const bridgePort = await freePort();
  // Ports go in config.env (read by proxyEnv) rather than relying on spawn
  // env overrides: an override for a key already present in the spread env
  // is not reliably delivered to the child on Windows, so the proxy would
  // bind the default 8797 and fail whenever it is already in use.
  writeFileSync(join(dir, 'config.env'), `RAYTACE_PORT=${port}\nRAYTRACE_BRIDGE_PORT=${bridgePort}\n`);
  // The environment `raytrace start` gives the proxy (config.env included).
  const envRun = spawnSync(process.execPath, ['--input-type=module', '-e',
    "const { proxyEnv } = await import(process.argv[1]); process.stdout.write(JSON.stringify(proxyEnv()));",
    pathToFileURL(join(root, 'src', 'config.mjs')).href], { env: { ...process.env, RAYTRACE_HOME: dir }, encoding: 'utf8' });
  assert.equal(envRun.status, 0, envRun.stderr);
  const env = JSON.parse(envRun.stdout);
  proxy = spawn(process.execPath, [join(root, 'proxy', 'raytace-proxy.mjs')], {
    cwd: dir,
    env: { ...env, RAYTRACE_PORT: String(port), RAYTRACE_DATA_DIR: dir, RAYTRACE_STORE: join(dir, 'events.jsonl') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const ready = await new Promise((resolve, reject) => {
    let log = '';
    proxy.stdout.on('data', (chunk) => {
      log += chunk;
      const match = log.match(/proxy listening on (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) resolve(match[1]);
    });
    let err = '';
    proxy.stderr.on('data', (chunk) => { err += chunk; });
    proxy.once('exit', (code) => reject(new Error(`proxy exited ${code}: ${log} ${err}`)));
  });

  // The local API is token-guarded; `raytrace open` hands the dashboard the same one.
  const auth = { authorization: `Bearer ${readFileSync(join(dir, 'api-token'), 'utf8').trim()}` };
  const control = { 'x-raytace-experiment': '1' };
  const url = `${ready}/raytace/traces/${turnId}/label`;
  // The dashboard's own gate: mutations carry x-raytace-experiment.
  const post = await fetch(url, { method: 'POST', headers: { ...auth, ...control, 'content-type': 'application/json' },
    body: JSON.stringify({ correct: false, first_bad_step: 'c_one', reason: 'ran the wrong suite' }) });
  assert.equal(post.status, 200, await post.clone().text());
  assert.equal((await post.json()).human_label.correct, false);

  const get = await fetch(url, { headers: auth });
  assert.equal((await get.json()).human_label.reason, 'ran the wrong suite');
  assert.ok(existsSync(join(dir, 'evidence.db')));

  // A typo must be refused with a readable message, not stored.
  const typo = await fetch(url, { method: 'POST', headers: { ...auth, ...control, 'content-type': 'application/json' },
    body: JSON.stringify({ first_bad_step: 'c_typo' }) });
  assert.equal(typo.status, 400);
  assert.match((await typo.json()).error, /not part of trace/);

  assert.equal((await fetch(url, { method: 'DELETE', headers: { ...auth, ...control } })).status, 200);
  assert.equal((await (await fetch(url, { headers: auth })).json()).human_label, null);
});
