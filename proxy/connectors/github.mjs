// GitHub Smart HTTP relay (#178): uses host `gh auth token`, scopes repos to sandboxes.json,
// restricts pushes to `refs/heads/raytrace/<id>/*`, and streams requests/responses.
import { spawnSync } from 'node:child_process';
import { PassThrough, Readable } from 'node:stream';
import { createGunzip, gunzipSync } from 'node:zlib';
import { githubRepo, pushPrefix } from '../../src/github.mjs';

const ZERO_OID = /^0{40,64}$/;
const VALID_ROUTE = /^\/([^/]+)\/([^/]+?)(?:\.git)?(\/info\/refs|\/git-upload-pack|\/git-receive-pack)$/;
const MAX_REF_HEADER = 256 * 1024;

export function defaultHostToken() {
  const res = spawnSync('gh', ['auth', 'token'], { encoding: 'utf8', windowsHide: true });
  return !res.error && res.status === 0 ? (String(res.stdout ?? '').trim() || null) : null;
}

function scanPktLines(buf) {
  const updates = [];
  let offset = 0;
  while (offset + 4 <= buf.length) {
    const lenHex = buf.subarray(offset, offset + 4).toString('ascii');
    if (lenHex === '0000') return { updates, complete: true };
    const len = Number.parseInt(lenHex, 16);
    if (!/^[0-9a-f]{4}$/i.test(lenHex) || !Number.isInteger(len) || len < 4) throw new Error('Malformed git-receive-pack pkt-line');
    if (offset + len > buf.length) return { updates, complete: false };
    const line = buf.subarray(offset + 4, offset + len).toString('utf8').split('\0')[0].trim();
    offset += len;
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 3) throw new Error(`Invalid ref update line: ${line}`);
    updates.push({ oldOid: parts[0], newOid: parts[1], ref: parts[2], isDelete: ZERO_OID.test(parts[1]) });
  }
  return { updates, complete: false };
}

/** Parses Git Smart HTTP pkt-line ref-update commands (raw or gzip). */
export function parseReceivePackRefs(bodyBuffer) {
  let buf = Buffer.isBuffer(bodyBuffer) ? bodyBuffer : Buffer.from(bodyBuffer ?? '');
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf);
  const { updates, complete } = scanPktLines(buf);
  if (!complete && buf.length > 0) throw new Error('Malformed git-receive-pack pkt-line');
  return updates;
}

function repoAccessMode(sandbox, repoName) {
  const target = repoName?.toLowerCase();
  if (!sandbox || !target) return null;
  if (sandbox.repo && String(sandbox.repo).toLowerCase() === target) return sandbox.repo_mode === 'read' ? 'read' : 'write';
  const entry = Array.isArray(sandbox.repos) ? sandbox.repos.find((r) => String(typeof r === 'string' ? r : r?.repo).toLowerCase() === target) : null;
  return entry ? (typeof entry === 'object' && entry.mode === 'read' ? 'read' : 'write') : null;
}

async function validateAndStreamPush(req, isGzip, allowedPrefix) {
  const iter = req[Symbol.asyncIterator]();
  const rawHead = [], decompressed = [];
  let headerBytes = 0, updates = null, gunzipErr = null;
  const gunzip = isGzip ? createGunzip() : null;
  if (gunzip) { gunzip.on('data', (d) => decompressed.push(d)); gunzip.on('error', (e) => { gunzipErr = e; }); }

  while (true) {
    const { value, done } = await iter.next();
    if (done) {
      if (gunzip) await new Promise((r) => { gunzip.once('end', r); gunzip.once('error', r); gunzip.end(); });
      if (gunzipErr) throw Object.assign(new Error('Malformed gzip stream'), { status: 400 });
      updates = parseReceivePackRefs(Buffer.concat(gunzip ? decompressed : rawHead));
      break;
    }
    const chunk = Buffer.from(value);
    rawHead.push(chunk);
    if ((headerBytes += chunk.length) > MAX_REF_HEADER) throw Object.assign(new Error('Ref header exceeds limit'), { status: 400 });
    if (gunzip) {
      await new Promise((r) => gunzip.write(chunk, r));
      if (gunzipErr) throw Object.assign(new Error('Malformed gzip stream'), { status: 400 });
    }
    const scanned = scanPktLines(Buffer.concat(gunzip ? decompressed : rawHead));
    if (scanned.complete) { updates = scanned.updates; gunzip?.destroy(); break; }
  }

  for (const u of updates) {
    if (u.isDelete || u.ref.includes('..') || !u.ref.startsWith(allowedPrefix)) {
      const detail = u.isDelete ? `ref deletion blocked (${u.ref})` : `push restricted to ${allowedPrefix}* (got ${u.ref})`;
      throw Object.assign(new Error(`Push denied: ${detail}`), { status: 403, target: u.ref, detail });
    }
  }
  const pass = new PassThrough();
  for (const c of rawHead) pass.write(c);
  void (async () => {
    try { for await (const rest of iter) if (!pass.write(rest)) await new Promise((r) => pass.once('drain', r)); pass.end(); }
    catch (err) { pass.destroy(err); }
  })();
  return Readable.toWeb(pass);
}

export function createGithubConnector({ getToken = defaultHostToken, fetchImpl = fetch, upstreamBase = 'https://github.com' } = {}) {
  return {
    service: 'github',
    async handle(req, res, { subPath, sandboxId, sandbox, recordAccess }) {
      const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      const match = VALID_ROUTE.exec(subPath);
      if (!match) return json(404, { error: 'Unsupported GitHub relay route.' });
      const repoName = githubRepo(`${match[1]}/${match[2]}`), endpoint = match[3];
      if (!repoName) return json(400, { error: 'Invalid GitHub repository name.' });
      const mode = repoAccessMode(sandbox, repoName);
      if (!mode) {
        recordAccess({ action: 'relay', target: repoName, allowed: false, status: 403, detail: 'repository not attached' });
        return json(403, { error: `Repository ${repoName} is not attached to sandbox ${sandboxId}.` });
      }
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const isPush = endpoint === '/git-receive-pack' || (endpoint === '/info/refs' && urlObj.searchParams.get('service') === 'git-receive-pack');
      if (isPush && mode === 'read') {
        recordAccess({ action: 'push', target: repoName, allowed: false, status: 403, detail: 'read-only repository' });
        return json(403, { error: `Repository ${repoName} is attached read-only.` });
      }
      let bodyStream;
      if (req.method === 'POST') {
        if (endpoint === '/git-receive-pack') {
          try { bodyStream = await validateAndStreamPush(req, String(req.headers['content-encoding'] || '').toLowerCase().includes('gzip'), `refs/heads/${pushPrefix(sandboxId)}`); }
          catch (err) {
            const status = err.status || 400;
            recordAccess({ action: 'push', target: err.target ? `${repoName}:${err.target}` : repoName, allowed: false, status, detail: err.detail || err.message });
            return json(status, { error: err.message });
          }
        } else bodyStream = Readable.toWeb(req);
      }
      const token = await getToken();
      if (!token) {
        recordAccess({ action: isPush ? 'push' : 'fetch', target: repoName, allowed: false, status: 503, detail: 'no host gh token' });
        return json(503, { error: 'Host GitHub CLI is not authenticated (run: gh auth login).' });
      }
      const headers = {
        authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`, 'user-agent': 'raytrace-github-relay',
        ...(req.headers['content-type'] ? { 'content-type': req.headers['content-type'] } : {}),
        ...(req.headers['content-encoding'] ? { 'content-encoding': req.headers['content-encoding'] } : {}),
      };
      let upstreamRes;
      try { upstreamRes = await fetchImpl(`${upstreamBase}/${repoName}.git${endpoint}${urlObj.search}`, { method: req.method, headers, ...(bodyStream ? { body: bodyStream, duplex: 'half' } : {}) }); }
      catch (err) { recordAccess({ action: isPush ? 'push' : 'fetch', target: repoName, allowed: false, status: 502, detail: err?.message || 'upstream error' }); return json(502, { error: err?.message || 'GitHub upstream request failed.' }); }
      const contentType = upstreamRes.headers.get('content-type');
      res.writeHead(upstreamRes.status, contentType ? { 'content-type': contentType } : {});
      if (upstreamRes.body) for await (const chunk of upstreamRes.body) if (!res.write(chunk)) await new Promise((r) => res.once('drain', r));
      res.end();
      recordAccess({ action: isPush ? 'push' : 'fetch', target: repoName, allowed: upstreamRes.ok, status: upstreamRes.status });
    },
  };
}
