import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localSandboxes } from '../proxy/local-sandboxes.mjs';

test('proxy distinguishes a missing local registry from invalid data', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'raytrace-proxy-registry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'sandboxes.json');
  const boxes = localSandboxes({ dataDir: dir });
  assert.deepEqual(await boxes.known(), []);
  assert.deepEqual(await boxes.list(), []);
  for (const contents of ['{"secret-marker":', '[]', 'null']) {
    await writeFile(file, contents);
    await assert.rejects(boxes.known(), /Invalid local sandbox registry/);
    await assert.rejects(boxes.list(), /Invalid local sandbox registry/);
    await assert.rejects(boxes.branch(`rtp-${'a'.repeat(32)}`), /Invalid local sandbox registry/);
    assert.equal(await readFile(file, 'utf8'), contents);
  }
});

test('proxy reports an unreadable registry instead of an empty list', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'raytrace-proxy-registry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'sandboxes.json'));
  await assert.rejects(localSandboxes({ dataDir: dir }).known(), /Cannot read local sandbox registry/);
});

test('sandbox listing endpoint reports a corrupted registry', { timeout: 20000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'raytrace-proxy-registry-http-'));
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  await writeFile(join(dir, 'sandboxes.json'), '{"incomplete":');
  const entry = fileURLToPath(new URL('../proxy/raytace-proxy.mjs', import.meta.url));
  const child = spawn(process.execPath, [entry], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, RAYTACE_PORT: String(port), RAYTACE_DATA_DIR: dir, RAYTACE_STORE: join(dir, 'events.jsonl') } });
  t.after(async () => {
    if (child.exitCode === null) {
      const done = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await done;
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await new Promise((resolve, reject) => {
    let errors = '';
    child.stderr.on('data', (chunk) => { errors += chunk; });
    child.stdout.on('data', (chunk) => { if (String(chunk).includes('proxy listening on')) resolve(); });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`Proxy exited ${code}: ${errors}`)));
  });
  const token = (await readFile(join(dir, 'api-token'), 'utf8')).trim();
  const response = await fetch(`http://127.0.0.1:${port}/raytace/sandboxes`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 500);
  assert.match((await response.json()).error, /Invalid local sandbox registry/);
  assert.equal(await readFile(join(dir, 'sandboxes.json'), 'utf8'), '{"incomplete":');
});
