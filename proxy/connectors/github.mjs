// GitHub Smart HTTP relay for local sandboxes (#178).
// Uses host `gh auth token` at request time so no GitHub credential ever
// enters the VM, scopes repos to what is attached to the sandbox, and
// restricts git-receive-pack pushes to `refs/heads/raytrace/<id>/...`.
import { spawnSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { githubRepo, pushPrefix } from '../../src/github.mjs';

const ZERO_OID = /^0{40,64}$/;
const VALID_ROUTE = /^\/([^/]+)\/([^/]+?)(?:\.git)?(\/info\/refs|\/git-upload-pack|\/git-receive-pack)$/;

export function defaultHostToken() {
  const res = spawnSync('gh', ['auth', 'token'], { encoding: 'utf8', windowsHide: true });
  if (res.error || res.status !== 0) return null;
  const token = String(res.stdout ?? '').trim();
  return token || null;
}

/** Parses Git Smart HTTP pkt-line ref-update commands (supports raw and gzip). */
export function parseReceivePackRefs(bodyBuffer) {
  let buf = Buffer.isBuffer(bodyBuffer) ? bodyBuffer : Buffer.from(bodyBuffer ?? '');
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    buf = gunzipSync(buf);
  }
  const updates = [];
  let offset = 0;
  while (offset + 4 <= buf.length) {
    const lenHex = buf.subarray(offset, offset + 4).toString('ascii');
    if (lenHex === '0000') break;
    const len = Number.parseInt(lenHex, 16);
    if (!Number.isInteger(len) || len < 4 || offset + len > buf.length) {
      throw new Error('Malformed git-receive-pack pkt-line');
    }
    const line = buf.subarray(offset + 4, offset + len).toString('utf8').split('\0')[0].trim();
    offset += len;
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 3) throw new Error(`Invalid ref update line: ${line}`);
    const [oldOid, newOid, ref] = parts;
    updates.push({ oldOid, newOid, ref, isDelete: ZERO_OID.test(newOid) });
  }
  return updates;
}

function repoAccessMode(sandbox, repoName) {
  if (!sandbox || !repoName) return null;
  const target = repoName.toLowerCase();
  if (sandbox.repo && String(sandbox.repo).toLowerCase() === target) {
    return sandbox.repo_mode === 'read' ? 'read' : 'write';
  }
  if (Array.isArray(sandbox.repos)) {
    const entry = sandbox.repos.find((r) => String(typeof r === 'string' ? r : r?.repo).toLowerCase() === target);
    if (!entry) return null;
    return typeof entry === 'object' && entry.mode === 'read' ? 'read' : 'write';
  }
  return null;
}

function readRawBody(req, maxBytes = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function createGithubConnector({
  getToken = defaultHostToken,
  fetchImpl = fetch,
  upstreamBase = 'https://github.com',
} = {}) {
  return {
    service: 'github',
    async handle(req, res, { subPath, sandboxId, sandbox, recordAccess }) {
      const json = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };

      const match = VALID_ROUTE.exec(subPath);
      if (!match) return json(404, { error: 'Unsupported GitHub relay route.' });
      const repoName = githubRepo(`${match[1]}/${match[2]}`);
      const endpoint = match[3];
      if (!repoName) return json(400, { error: 'Invalid GitHub repository name.' });

      const mode = repoAccessMode(sandbox, repoName);
      if (!mode) {
        recordAccess({ action: 'relay', target: repoName, allowed: false, status: 403, detail: 'repository not attached' });
        return json(403, { error: `Repository ${repoName} is not attached to sandbox ${sandboxId}.` });
      }

      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const serviceParam = urlObj.searchParams.get('service');
      const isPush = endpoint === '/git-receive-pack' || (endpoint === '/info/refs' && serviceParam === 'git-receive-pack');
      if (isPush && mode === 'read') {
        recordAccess({ action: 'push', target: repoName, allowed: false, status: 403, detail: 'read-only repository' });
        return json(403, { error: `Repository ${repoName} is attached read-only.` });
      }

      let body = Buffer.alloc(0);
      if (req.method === 'POST') {
        try {
          body = await readRawBody(req);
        } catch (err) {
          return json(err.status || 400, { error: err.message });
        }
      }

      if (endpoint === '/git-receive-pack') {
        let updates;
        try {
          updates = parseReceivePackRefs(body);
        } catch (err) {
          recordAccess({ action: 'push', target: repoName, allowed: false, status: 400, detail: err.message });
          return json(400, { error: err.message });
        }
        const allowedPrefix = `refs/heads/${pushPrefix(sandboxId)}`;
        for (const u of updates) {
          if (u.isDelete || u.ref.includes('..') || !u.ref.startsWith(allowedPrefix)) {
            const detail = u.isDelete
              ? `ref deletion blocked (${u.ref})`
              : `push restricted to ${allowedPrefix}* (got ${u.ref})`;
            recordAccess({ action: 'push', target: `${repoName}:${u.ref}`, allowed: false, status: 403, detail });
            return json(403, { error: `Push denied: ${detail}` });
          }
        }
      }

      const token = await getToken();
      if (!token) {
        recordAccess({ action: isPush ? 'push' : 'fetch', target: repoName, allowed: false, status: 503, detail: 'no host gh token' });
        return json(503, { error: 'Host GitHub CLI is not authenticated (run: gh auth login).' });
      }

      const upstreamUrl = `${upstreamBase}/${repoName}.git${endpoint}${urlObj.search}`;
      const auth = Buffer.from(`x-access-token:${token}`).toString('base64');
      const headers = {
        authorization: `Basic ${auth}`,
        'user-agent': 'raytrace-github-relay',
        ...(req.headers['content-type'] ? { 'content-type': req.headers['content-type'] } : {}),
        ...(req.headers['content-encoding'] ? { 'content-encoding': req.headers['content-encoding'] } : {}),
      };

      const upstreamRes = await fetchImpl(upstreamUrl, {
        method: req.method,
        headers,
        body: req.method === 'POST' ? body : undefined,
      });
      const resBuf = Buffer.from(await upstreamRes.arrayBuffer());
      const contentType = upstreamRes.headers.get('content-type');
      res.writeHead(upstreamRes.status, contentType ? { 'content-type': contentType } : {});
      res.end(resBuf);

      recordAccess({
        action: isPush ? 'push' : 'fetch',
        target: repoName,
        allowed: upstreamRes.ok,
        status: upstreamRes.status,
      });
    },
  };
}
