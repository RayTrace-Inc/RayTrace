/** A turn whose final reply Claude Code never wrote, from the real sandbox hook through the
 * real proxy to the run's recording health, and back once the reply does arrive (#1015). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { readTraces } from '../proxy/trace-view.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const PROJECT = `rtp-${'7'.repeat(32)}`;
const session = 'dddddddd-4444-4444-8444-444444444444';
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const freePort = () => new Promise((done, fail) => {
  const server = createServer();
  server.on('error', fail);
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => done(port)); });
});

test('a missing final reply shows in its own run\'s health, and goes away once a later hook delivers it (#1015)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-reply-health-'));
  const home = join(dir, 'home'), data = join(dir, 'data'), token = 'e'.repeat(48), port = await freePort();
  const transcript = join(home, '.claude', 'projects', '-workspace', `${session}.jsonl`);
  mkdirSync(join(transcript, '..'), { recursive: true }); mkdirSync(join(home, '.raytace'), { recursive: true }); mkdirSync(data);
  writeFileSync(join(home, '.raytace', 'sandbox-token'), token);
  writeFileSync(join(data, 'sandboxes.json'), JSON.stringify({ [PROJECT]: { name: 'test-sb', token, root: '/workspace', created: Date.now() } }));
  const hook = join(dir, 'hook.mjs');
  writeFileSync(hook, readFileSync(join(root, 'worker/sandbox/claude-hook.mjs'), 'utf8')
    .replace("const STATE_DIR = '/tmp/raytace-claude';", `const STATE_DIR = ${JSON.stringify(join(dir, 'state'))};`));
  const run = (event) => {
    const result = spawnSync(process.execPath, [hook], { encoding: 'utf8', timeout: 15000,
      env: { ...process.env, HOME: home, RAYTRACE_BROKER: `http://127.0.0.1:${port}`, RAYTRACE_STOP_WAIT_MS: '300' },
      input: JSON.stringify({ session_id: session, transcript_path: transcript, hook_event_name: event }) });
    assert.equal(result.status, 0, result.stderr);
  };
  const start = Date.now() - 60_000;
  const line = (at, type, message, extra) => JSON.stringify({ type, sessionId: session, timestamp: new Date(start + at).toISOString(), message: { role: type, ...message }, ...extra }) + '\n';
  const proxy = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'proxy/raytace-proxy.mjs')], { stdio: 'ignore',
    env: { ...process.env, HOME: dir, PORT: '0', RAYTACE_DATA_DIR: data, RAYTACE_DB: join(data, 'evidence.db'), RAYTRACE_BRIDGE_PORT: String(port), RAYTACE_GVISOR_FORWARDER: '0' } });
  /** The run once `ready` says it is as expected, or as it was after 10 seconds. */
  const settled = async (ready) => {
    let trace;
    for (const until = Date.now() + 10_000; Date.now() < until; await pause(50)) {
      const db = openEvidenceStore(join(data, 'evidence.db'), { readOnly: true });
      try { [trace] = await readTraces(db); } finally { db.close(); }
      if (trace && ready(trace)) break;
    }
    return trace;
  };
  try {
    for (let i = 0; ; i += 1) {
      if (await fetch(`http://127.0.0.1:${port}/raytace/identity`).then((res) => res.ok, () => false)) break;
      assert.ok(i < 100, 'the proxy did not start');
      await pause(50);
    }
    writeFileSync(transcript, line(0, 'user', { content: 'Start server' })
      + line(1000, 'assistant', { id: 'm1', model: 'claude-haiku-5-5', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm start' } }] }, { requestId: 'r1' })
      + line(2000, 'user', { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }));
    run('Stop');
    const missing = await settled((trace) => trace.captureHealth.issues.length > 0);
    assert.deepEqual(missing.captureHealth.issues.map((issue) => [issue.reason, issue.detail]), [['final_reply_missing', 'final_reply_not_flushed']]);
    assert.equal(missing.captureHealth.run.history, 'gaps_detected');

    appendFileSync(transcript, line(3000, 'assistant', { id: 'm2', model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'It is running.' }] }, { requestId: 'r2' }));
    run('SessionEnd');
    const whole = await settled((trace) => trace.captureHealth.issues.length === 0 && JSON.stringify(trace).includes('It is running.'));
    assert.deepEqual(whole.captureHealth.issues, []);
    assert.notEqual(whole.captureHealth.run.history, 'gaps_detected');
    assert.ok(JSON.stringify(whole).includes('It is running.'));
  } finally {
    const gone = new Promise((done) => proxy.once('exit', done));
    proxy.kill();
    await gone;
    rmSync(dir, { recursive: true, force: true });
  }
});
