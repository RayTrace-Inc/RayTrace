import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { createExternalServiceRegistry } from '../proxy/external-services.mjs';
import { createGithubConnector, parseReceivePackRefs } from '../proxy/connectors/github.mjs';
import { startSandboxBridge } from '../proxy/sandbox-bridge.mjs';

const pkt = (s) => Buffer.concat([Buffer.from((s.length + 4).toString(16).padStart(4, '0')), Buffer.from(s)]);
const ZERO = '0'.repeat(40), OID = 'a'.repeat(40), VALID_REF = 'refs/heads/raytrace/12345678/work';

test('connector registry, push ref security checks, gzip streams, read-only guard, and upstream failure evidence', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-ext-')), store = openEvidenceStore(join(dir, 'evidence.db'));
  let bridge, upstream, sawAuth = '', streamedLen = 0, failUpstream = false;
  t.after(async () => { await Promise.all([bridge, upstream].map((s) => new Promise((r) => (s ? s.close(r) : r())))); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const sid = 'rtp-' + '12345678'.repeat(4), tokW = 'tok_' + 'w'.repeat(44), tokR = 'tok_' + 'r'.repeat(44);
  writeFileSync(join(dir, 'sandboxes.json'), JSON.stringify({ [sid]: { name: 'w', repo: 'acme/app', token: tokW }, ['rtp-' + 'aaaaaaaa'.repeat(4)]: { name: 'r', repo: 'acme/ro', repo_mode: 'read', token: tokR } }));
  upstream = createServer(async (req, res) => { sawAuth = req.headers.authorization || ''; for await (const c of req) streamedLen += c.length; res.writeHead(200).end('PACK_OK'); });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upUrl = `http://127.0.0.1:${upstream.address().port}`;
  const registry = createExternalServiceRegistry([createGithubConnector({
    getToken: async () => 'ghs_secret_tok', upstreamBase: upUrl,
    fetchImpl: (u, o) => (failUpstream ? Promise.reject(new Error('ECONNREFUSED')) : fetch(u, o)),
  })]);
  assert.deepEqual(registry.list(), ['github']);
  bridge = startSandboxBridge({ dataDir: dir, port: 0, ingest: async () => ({ status: 202, body: {} }), externalServices: registry, recordExternalAccess: (e) => store.recordExternalAccess(e) });
  await new Promise((r) => bridge.once('listening', r));
  const call = (p, { tok = tokW, body, hdr = {} } = {}) => fetch(`http://127.0.0.1:${bridge.address().port}/raytace/external/github/${p}`, { method: body ? 'POST' : 'GET', headers: { 'x-raytace-sandbox-token': tok, ...hdr }, ...(body ? { body } : {}) });

  assert.equal((await call('acme/other/info/refs?service=git-upload-pack')).status, 403);
  assert.equal((await call('acme/ro/info/refs?service=git-receive-pack', { tok: tokR })).status, 403);
  assert.equal((await call('acme/app/git-receive-pack', { body: Buffer.concat([pkt(`${ZERO} ${OID} ${VALID_REF}\n`), pkt(`${ZERO} ${OID} refs/heads/main\n`), Buffer.from('0000P')]) })).status, 403);
  assert.equal((await call('acme/app/git-receive-pack', { body: Buffer.concat([pkt(`${OID} ${ZERO} ${VALID_REF}\n`), Buffer.from('0000P')]) })).status, 403);
  const badGz = gzipSync(Buffer.concat([pkt(`${ZERO} ${OID} refs/heads/main\n`), Buffer.from('0000P')]));
  assert.equal((await call('acme/app/git-receive-pack', { body: badGz, hdr: { 'content-encoding': 'gzip' } })).status, 403);
  assert.equal(sawAuth, '');

  const goodGz = gzipSync(Buffer.concat([pkt(`${ZERO} ${OID} ${VALID_REF}\n`), Buffer.from('0000PACKDATA')]));
  assert.equal(parseReceivePackRefs(goodGz)[0].ref, VALID_REF);
  const rOk = await call('acme/app/git-receive-pack', { body: goodGz, hdr: { 'content-encoding': 'gzip' } });
  assert.equal(rOk.status, 200);
  assert.equal(streamedLen, goodGz.length);
  assert.equal(Buffer.from(sawAuth.slice(6), 'base64').toString('utf8'), 'x-access-token:ghs_secret_tok');

  failUpstream = true;
  assert.equal((await call('acme/app/info/refs?service=git-upload-pack')).status, 502);
  const rows = store.externalAccessForSandbox(sid);
  assert.equal(rows[0].allowed, false);
  assert.equal(rows[0].detail, 'ECONNREFUSED');
  assert.equal(JSON.stringify(rows).includes('ghs_secret_tok'), false);
});
