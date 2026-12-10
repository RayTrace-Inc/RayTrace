import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const hook = join(root, 'worker', 'sandbox', 'codex-hook.mjs');

function runHook(input, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hook], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve(stderr) : reject(new Error(`hook exited ${code}: ${stderr}`)));
    child.stdin.end(JSON.stringify(input));
  });
}

test('Codex hook saves a submitted prompt and sends it with the final answer on Stop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-codex-hook-'));
  const tokenFile = join(dir, '.raytace', 'sandbox-token');
  mkdirSync(dirname(tokenFile), { recursive: true });
  writeFileSync(tokenFile, 'sandbox-secret\n', { mode: 0o600 });
  let received = null;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = { path: req.url, token: req.headers['x-raytace-sandbox-token'], note: JSON.parse(Buffer.concat(chunks).toString()) };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const env = {
    ...process.env,
    HOME: dir,
    RAYTRACE_CODEX_STATE_DIR: join(dir, 'state'),
    RAYTRACE_SANDBOX_TOKEN_FILE: tokenFile,
    RAYTRACE_BROKER: `http://127.0.0.1:${server.address().port}`,
  };
  const common = { session_id: 'session_1', turn_id: 'turn_1', model: 'gpt-test' };
  try {
    await runHook({ ...common, hook_event_name: 'UserPromptSubmit', prompt: 'Please fix the page' }, env);
    const state = join(env.RAYTRACE_CODEX_STATE_DIR, 'session_1', 'turn_1.json');
    assert.equal(existsSync(state), true);
    await runHook({ ...common, hook_event_name: 'Stop', last_assistant_message: 'Fixed the page.' }, env);
    assert.equal(received.path, '/raytace/ingest/codex');
    assert.equal(received.token, 'sandbox-secret');
    assert.equal(received.note.prompt, 'Please fix the page');
    assert.equal(received.note.answer, 'Fixed the page.');
    assert.equal(received.note.session_id, 'session_1');
    assert.equal(received.note.turn_id, 'turn_1');
    assert.equal(existsSync(state), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex hook ignores unrelated and malformed events without failing the agent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-codex-hook-empty-'));
  try {
    await runHook({ hook_event_name: 'SessionStart', session_id: 's', turn_id: 't' }, {
      ...process.env, RAYTRACE_CODEX_STATE_DIR: join(dir, 'state'),
    });
    await runHook({ hook_event_name: 'UserPromptSubmit', session_id: '../bad', turn_id: 't', prompt: 'hello' }, {
      ...process.env, RAYTRACE_CODEX_STATE_DIR: join(dir, 'state'),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
