import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openEvidenceStore } from './evidence-store.mjs';
import { readToken } from './local-token.mjs';

test('local Context finds persisted turns beyond the history window', { timeout: 20_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'raytrace-context-'));
  let child;
  let exited;
  t.after(async () => {
    if (child?.exitCode === null) child.kill('SIGTERM');
    await exited;
    await rm(home, { recursive: true, force: true });
  });
  const modelToken = 'gh' + 'p_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  function addTurns(start, end) {
    const writer = openEvidenceStore(join(home, 'evidence.db'));
    try {
      for (let i = start; i <= end; i++) {
        const stamp = new Date(1_796_000_000_000 + i * 1000).toISOString();
        const input = [{ role: 'user', type: 'message', content: `Context for turn ${i}${i === 1 ? `: ${modelToken}` : ''}` }];
        writer.recordExchange({
          event_type: 'model.exchange', span_id: `context-${i}`, trace_id: `context-${i}`,
          session_id: `rtp-${String(i % 2).repeat(32)}`, session_started_at: stamp,
          provider: 'openai', route: '/v1/responses', method: 'POST',
          timestamp: stamp, completed_at: stamp,
          request: { payload: { model: 'test-model', input } },
          response: { status: 200, payload: { status: 'completed', output: [
            { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `Reply to turn ${i}` }] },
          ] } },
        });
      }
      return Object.fromEntries(writer.db.prepare('SELECT id, turn_id FROM agent_exchanges').all().map(({ id, turn_id }) => [id, turn_id]));
    } finally {
      writer.close();
    }
  }
  const ids = addTurns(1, 100);
  const setup = "const original = globalThis.fetch; globalThis.fetch = (url, options) => String(url) === 'https://openrouter.ai/api/v1/models' ? Promise.resolve(Response.json({data:[]})) : original(url, options);";
  const cli = fileURLToPath(new URL('./raytace-proxy.mjs', import.meta.url));
  child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(setup)}`, cli], {
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, LIMA_HOME: home,
      RAYTACE_DATA_DIR: home, RAYTACE_PORT: '0', RAYTRACE_BRIDGE_PORT: '0', RAYTACE_PROVIDER: 'native' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  exited = once(child, 'exit');
  const address = await new Promise((resolve, reject) => {
    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const match = stdout.match(/RayTrace proxy listening on (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) resolve(match[1]);
    });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`Proxy exited: ${code}`)));
  });
  const get = (path, authenticated = true) => fetch(address + path, {
    headers: authenticated ? { authorization: `Bearer ${readToken(home)}` } : {},
  });
  const context = (id) => `/raytace/prompt-context/${id}`;
  const old = context(ids['context-1']);
  assert.equal((await get(old)).status, 200);
  const latest = addTurns(101, 101)['context-101'];
  const direct = await get(`/raytace/traces?trace=${ids['context-1']}`);
  assert.equal(direct.status, 200);
  assert.equal((await direct.json()).traces[0].id, ids['context-1']);
  const persisted = await get(old);
  assert.equal(persisted.status, 200);
  const oldJson = await persisted.text();
  assert.doesNotMatch(oldJson, new RegExp(modelToken));
  const item = await get(old + '/item/0');
  assert.equal(item.status, 200);
  assert.match(await item.text(), /^Context for turn 1: \[REDACTED:github_token\]$/);
  const recentItem = await get(context(latest) + '/item/0');
  assert.equal(recentItem.status, 200);
  assert.equal(await recentItem.text(), 'Context for turn 101');
  for (const path of [old + '/item/999', context('missing'), context('missing') + '/item/0']) {
    assert.equal((await get(path)).status, 404);
  }
  assert.equal((await get(old + '/item/0', false)).status, 401);
});
