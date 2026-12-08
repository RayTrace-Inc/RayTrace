import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createExternalServiceRegistry } from '../proxy/external-services.mjs';
import { createGithubConnector, parseReceivePackRefs } from '../proxy/connectors/github.mjs';
import { startSandboxBridge } from '../proxy/sandbox-bridge.mjs';

function pktLine(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = (payload.length + 4).toString(16).padStart(4, '0');
  return Buffer.concat([Buffer.from(len, 'ascii'), payload]);
}

function receivePackBody(lines, { gzip = false } = {}) {
  const raw = Buffer.concat([...lines.map(pktLine), Buffer.from('0000', 'ascii')]);
  return gzip ? gzipSync(raw) : raw;
}

test('parseReceivePackRefs parses raw and gzipped pkt-lines and flags deletions', () => {
  const oidA = '1'.repeat(40);
  const oidB = '2'.repeat(40);
  const zero = '0'.repeat(40);
  const body = receivePackBody([
    `${oidA} ${oidB} refs/heads/raytrace/12345678/work\0report-status`,
    `${oidA} ${zero} refs/heads/raytrace/12345678/old`,
  ], { gzip: true });

  const refs = parseReceivePackRefs(body);
  assert.equal(refs.length, 2);
  assert.deepEqual(refs[0], { oldOid: oidA, newOid: oidB, ref: 'refs/heads/raytrace/12345678/work', isDelete: false });
  assert.equal(refs[1].isDelete, true);
});

test('GitHub relay enforces repo attachment, branch push scope, and injects host token without leaking it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-ext-'));
  const token = 'tok_' + 'x'.repeat(44);
  const sandboxId = 'rtp-1234567890abcdef1234567890abcdef';
  writeFileSync(join(dir, 'sandboxes.json'), JSON.stringify({
    [sandboxId]: { name: 'box', token, repo: 'acme/app', repos: [{ repo: 'acme/readonly', mode: 'read' }] },
  }));

  const upstreamCalls = [];
  const recorded = [];
  const hostSecret = 'ghp_host_secret_value_never_logged';
  const connector = createGithubConnector({
    getToken: async () => hostSecret,
    fetchImpl: async (url, init) => {
      upstreamCalls.push({ url, method: init.method, auth: init.headers.authorization });
      return new Response('ok-git-pack', { status: 200, headers: { 'content-type': 'application/x-git-upload-pack-result' } });
    },
  });

  const server = startSandboxBridge({
    dataDir: dir,
    port: 0,
    ingest: async () => ({ status: 200, body: {} }),
    externalServices: createExternalServiceRegistry([connector]),
    recordExternalAccess: (entry) => recorded.push(entry),
  });
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. Unknown sandbox token -> 403
  const badAuth = await fetch(`${base}/raytace/external/github/acme/app.git/info/refs?service=git-upload-pack`, {
    headers: { 'x-raytace-sandbox-token': 'invalid' },
  });
  assert.equal(badAuth.status, 403);

  // 2. Unattached repo -> 403
  const unattached = await fetch(`${base}/raytace/external/github/other/repo.git/info/refs?service=git-upload-pack`, {
    headers: { 'x-raytace-sandbox-token': token },
  });
  assert.equal(unattached.status, 403);

  // 3. Read-only repo push -> 403
  const roPush = await fetch(`${base}/raytace/external/github/acme/readonly.git/info/refs?service=git-receive-pack`, {
    headers: { 'x-raytace-sandbox-token': token },
  });
  assert.equal(roPush.status, 403);

  // 4. Allowed fetch -> 200 and injects Basic auth upstream
  const fetchRes = await fetch(`${base}/raytace/external/github/acme/app.git/git-upload-pack`, {
    method: 'POST',
    headers: { 'x-raytace-sandbox-token': token },
    body: Buffer.from('0000'),
  });
  assert.equal(fetchRes.status, 200);
  assert.equal(await fetchRes.text(), 'ok-git-pack');
  assert.equal(upstreamCalls.length, 1);
  assert.ok(upstreamCalls[0].auth.startsWith('Basic '));

  // 5. Blocked push to refs/heads/main -> 403, never hits upstream
  const oidA = 'a'.repeat(40);
  const oidB = 'b'.repeat(40);
  const pushMain = await fetch(`${base}/raytace/external/github/acme/app.git/git-receive-pack`, {
    method: 'POST',
    headers: { 'x-raytace-sandbox-token': token },
    body: receivePackBody([`${oidA} ${oidB} refs/heads/main`]),
  });
  assert.equal(pushMain.status, 403);
  assert.equal(upstreamCalls.length, 1);

  // 6. Allowed push to refs/heads/raytrace/12345678/work -> 200
  const pushWork = await fetch(`${base}/raytace/external/github/acme/app.git/git-receive-pack`, {
    method: 'POST',
    headers: { 'x-raytace-sandbox-token': token },
    body: receivePackBody([`${oidA} ${oidB} refs/heads/raytrace/12345678/work`]),
  });
  assert.equal(pushWork.status, 200);
  assert.equal(upstreamCalls.length, 2);

  // Recorded evidence never contains host token
  assert.equal(JSON.stringify(recorded).includes(hostSecret), false);
  assert.ok(recorded.some((e) => e.action === 'push' && e.allowed === false));
  assert.ok(recorded.some((e) => e.action === 'push' && e.allowed === true));
});
