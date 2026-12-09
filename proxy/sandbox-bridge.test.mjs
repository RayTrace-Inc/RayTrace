import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { ensureToken, readToken } from './local-token.mjs';
import { startSandboxBridge } from './sandbox-bridge.mjs';

test('ensureToken creates a 0600 token inside a 0700 directory and reuses it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-tok-'));
  try {
    const sub = join(dir, 'data');
    assert.equal(readToken(sub), null);
    const first = ensureToken(sub);
    assert.match(first, /^[a-f0-9]{64}$/);
    assert.equal(ensureToken(sub), first);
    assert.equal(readToken(sub), first);
    if (process.platform !== 'win32') {
      assert.equal(statSync(sub).mode & 0o777, 0o700);
      assert.equal(statSync(join(sub, 'api-token')).mode & 0o777, 0o600);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sandbox bridge authenticates sandboxes, validates bodies, enforces size limit, and forwards ingest results', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-bridge-'));
  const token = 'a'.repeat(48);
  writeFileSync(join(dir, 'sandboxes.json'), JSON.stringify({ 'rtp-0123456789abcdef0123456789abcdef': { token } }));

  let lastCall = null;
  let shouldThrow = false;
  const bridge = startSandboxBridge({
    dataDir: dir,
    port: 0,
    maxBody: 64,
    ingest: async (sandbox, note) => {
      if (shouldThrow) throw new Error('disk full');
      lastCall = { sandbox, note };
      return { status: 200, body: { ok: true, offset: note.offset ?? 0 } };
    },
  });

  await new Promise((resolve) => bridge.once('listening', resolve));
  const { port } = bridge.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const idRes = await fetch(`${base}/raytace/identity`);
    assert.equal(idRes.status, 200);
    assert.deepEqual(await idRes.json(), { service: 'raytrace-bridge', version: 1 });

    const notFound = await fetch(`${base}/raytace/other`, { method: 'POST' });
    assert.equal(notFound.status, 404);

    const badToken = await fetch(`${base}/raytace/ingest/claude-code`, {
      method: 'POST',
      headers: { 'x-raytace-sandbox-token': 'short' },
      body: '{}',
    });
    assert.equal(badToken.status, 403);

    const badJson = await fetch(`${base}/raytace/ingest/claude-code`, {
      method: 'POST',
      headers: { 'x-raytace-sandbox-token': token },
      body: '{not-json',
    });
    assert.equal(badJson.status, 400);

    const arrayJson = await fetch(`${base}/raytace/ingest/claude-code`, {
      method: 'POST',
      headers: { 'x-raytace-sandbox-token': token },
      body: '[1,2,3]',
    });
    assert.equal(arrayJson.status, 400);

    const tooLarge = await fetch(`${base}/raytace/ingest/claude-code`, {
      method: 'POST',
      headers: { 'x-raytace-sandbox-token': token },
      body: JSON.stringify({ data: 'x'.repeat(100) }),
    });
    assert.equal(tooLarge.status, 413);

    const ok = await fetch(`${base}/raytace/ingest/claude-code`, {
      method: 'POST',
      headers: { 'x-raytace-sandbox-token': token, 'content-type': 'application/json' },
      body: JSON.stringify({ offset: 42 }),
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, offset: 42 });
    assert.deepEqual(lastCall, { sandbox: 'rtp-0123456789abcdef0123456789abcdef', note: { offset: 42 } });

    shouldThrow = true;
    const errRes = await fetch(`${base}/raytace/ingest/claude-code`, {
      method: 'POST',
      headers: { 'x-raytace-sandbox-token': token },
      body: JSON.stringify({ offset: 1 }),
    });
    assert.equal(errRes.status, 500);
    assert.deepEqual(await errRes.json(), { error: 'disk full' });
  } finally {
    await new Promise((resolve) => bridge.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sandbox bridge forwards authenticated OpenAI compatible requests with their sandbox session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-aider-'));
  const token = 'b'.repeat(48);
  const session = 'rtp-0123456789abcdef0123456789abcdef';
  writeFileSync(join(dir, 'sandboxes.json'), JSON.stringify({ [session]: { token, created: '2026-12-01T00:00:00.000Z' } }));
  let forwarded;
  const upstream = await new Promise((resolve) => {
    const server = createServer(async (req, res) => {
      forwarded = { url: req.url, headers: req.headers, body: await new Promise((done) => { const chunks=[]; req.on('data',(chunk)=>chunks.push(chunk)); req.on('end',()=>done(Buffer.concat(chunks).toString())); }) };
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
  const bridge = startSandboxBridge({ dataDir: dir, port: 0, ingest: async () => ({ status: 200, body: {} }), proxyUrl: `http://127.0.0.1:${upstream.address().port}` });
  await new Promise((resolve) => bridge.once('listening', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${bridge.address().port}/raytace/openai/${token}/v1/chat/completions?stream=true`, {
      method: 'POST', headers: { authorization: 'Bearer api-key', 'content-type': 'application/json', 'x-raytace-session-id': 'forged' }, body: '{"model":"openai/gpt-4o"}',
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(forwarded.url, '/v1/chat/completions?stream=true');
    assert.equal(forwarded.headers.authorization, 'Bearer api-key');
    assert.equal(forwarded.headers['x-raytace-session-id'], session);
    assert.equal(forwarded.headers['x-raytace-session-started-at'], '2026-12-01T00:00:00.000Z');
    assert.equal(forwarded.body, '{"model":"openai/gpt-4o"}');
    const denied = await fetch(`http://127.0.0.1:${bridge.address().port}/raytace/openai/${'c'.repeat(48)}/v1/chat/completions`, { method: 'POST', body: '{}' });
    assert.equal(denied.status, 403);
    for (const blockedPath of ['/v1/files', '/v1/fine_tuning/jobs']) {
      const blocked = await fetch(`http://127.0.0.1:${bridge.address().port}/raytace/openai/${token}${blockedPath}`, { method: 'POST', body: '{}' });
      assert.equal(blocked.status, 404);
    }
    assert.equal(forwarded.url, '/v1/chat/completions?stream=true', 'disallowed paths are never forwarded upstream');
  } finally {
    await Promise.all([new Promise((resolve) => bridge.close(resolve)), new Promise((resolve) => upstream.close(resolve))]);
    rmSync(dir, { recursive: true, force: true });
  }
});
