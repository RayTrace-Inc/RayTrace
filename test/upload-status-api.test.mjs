import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { uploadStatus } from '../src/upload.mjs';

// `raytrace upload status` used its own copy of the API client, without the shared
// client's handling of network failures and broken responses.
function setup(t, respond) {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-upload-status-'));
  const changes = { RAYTRACE_HOME: home, RAYTRACE_API_KEY: 'test-key', RAYTRACE_API_URL: 'https://api.test' };
  const before = Object.fromEntries(Object.keys(changes).map(key => [key, process.env[key]]));
  Object.assign(process.env, changes);
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  t.mock.method(globalThis, 'fetch', respond);
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(String(line)));
  return lines;
}

test('upload status reports an unreachable API like the other cloud commands', async t => {
  setup(t, async () => { throw new TypeError('fetch failed'); });
  await assert.rejects(uploadStatus(), /Cannot reach RayTrace at https:\/\/api\.test/);
});

test('upload status fails on a broken response instead of printing default plan values', async t => {
  const lines = setup(t, async () => new Response('{"plan":', { status: 200 }));
  await assert.rejects(uploadStatus(), /Invalid JSON response/);
  assert.deepEqual(lines, []);
});

test('upload status keeps the HTTP error from the API', async t => {
  setup(t, async () => Response.json({ error: 'Token expired' }, { status: 401 }));
  await assert.rejects(uploadStatus(), error => error.status === 401 && error.message === 'Token expired');
});

test('upload status still prints the plan and sandboxes', async t => {
  const seen = [];
  const lines = setup(t, async (url, init) => {
    seen.push({ path: new URL(url).pathname, auth: init.headers.authorization });
    return new URL(url).pathname === '/v1/me'
      ? Response.json({ plan: { label: 'Pro', storage_used_bytes: 0, storage_bytes: 1048576, retention_days: 30, max_live: 3 } })
      : Response.json([]);
  });
  await uploadStatus();
  assert.deepEqual(seen, [{ path: '/v1/me', auth: 'Bearer test-key' }, { path: '/v1/sandboxes', auth: 'Bearer test-key' }]);
  assert.equal(lines[0], 'Plan: Pro');
  assert.match(lines[1], /^Evidences storage: .* of .* used$/);
  assert.equal(lines[2], 'Retention: 30 days');
  assert.equal(lines[3], 'Sandboxes: up to 3 live');
});
