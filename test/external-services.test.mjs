import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { createExternalServiceRegistry } from '../proxy/external-services.mjs';
import { createGithubConnector, parseReceivePackRefs } from '../proxy/connectors/github.mjs';
import { startSandboxBridge } from '../proxy/sandbox-bridge.mjs';

const pkt = (s) => Buffer.concat([Buffer.from((s.length + 4).toString(16).padStart(4, '0')), Buffer.from(s)]);

test('connector registry, pkt-line parser, streaming pack validation, and SQLite evidence', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-ext-')), store = openEvidenceStore(join(dir, 'evidence.db'));
  let bridge, upstream, sawAuth = '', streamedLen = 0;
  t.after(async () => { await Promise.all([bridge, upstream].map((s) => new Promise((r) => (s ? s.close(r) : r())))); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const sid = 'rtp-' + '12345678'.repeat(4), tok = 'tok_' + 'x'.repeat(44);
  writeFileSync(join(dir, 'sandboxes.json'), JSON.stringify({ [sid]: { name: 'box', repo: 'acme/app', token: tok } }));
  upstream = createServer(async (req, res) => { sawAuth = req.headers.authorization || ''; for await (const c of req) streamedLen += c.length; res.writeHead(200).end('PACK_OK'); });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const registry = createExternalServiceRegistry([createGithubConnector({ getToken: async () => 'ghs_secret_tok', upstreamBase: `http://127.0.0.1:${upstream.address().port}` })]);
  assert.deepEqual(registry.list(), ['github']);
  bridge = startSandboxBridge({ dataDir: dir, port: 0, ingest: async () => ({ status: 202, body: {} }), externalServices: registry, recordExternalAccess: (e) => store.recordExternalAccess(e) });
  await new Promise((r) => bridge.once('listening', r));
  const base = `http://127.0.0.1:${bridge.address().port}`;
  const call = (p, body) => fetch(`${base}/raytace/external/github/${p}`, { method: body ? 'POST' : 'GET', headers: { 'x-raytace-sandbox-token': tok }, ...(body ? { body } : {}) });

  assert.equal((await call('acme/other/info/refs?service=git-upload-pack')).status, 403);
  const badPack = Buffer.concat([pkt(`${'0'.repeat(40)} ${'a'.repeat(40)} refs/heads/main\n`), Buffer.from('0000PACK')]);
  assert.equal((await call('acme/app/git-receive-pack', badPack)).status, 403);
  assert.equal(sawAuth, '');
  const goodPack = Buffer.concat([pkt(`${'0'.repeat(40)} ${'b'.repeat(40)} refs/heads/raytrace/12345678/work\n`), Buffer.from('0000PACKDATA')]);
  assert.equal(parseReceivePackRefs(goodPack)[0].ref, 'refs/heads/raytrace/12345678/work');
  const rOk = await call('acme/app/git-receive-pack', goodPack);
  assert.equal(rOk.status, 200);
  assert.equal(await rOk.text(), 'PACK_OK');
  assert.equal(streamedLen, goodPack.length);
  assert.equal(Buffer.from(sawAuth.slice(6), 'base64').toString('utf8'), 'x-access-token:ghs_secret_tok');

  const rows = store.externalAccessForSandbox(sid);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].allowed, true);
  assert.equal(JSON.stringify(rows).includes('ghs_secret_tok'), false);
});
