// `raytrace sandbox list` is the list a person reads to tell a sandbox they
// just made from one that has been running a while. `formatAge` (#468) floors
// the age and prints seconds under a minute, and `local-sandbox.mjs`, `mcp.mjs`
// and `share.mjs` all use it -- but the cloud list kept its own
// `Math.round((Date.now() - created) / 60000)`, which prints `0 min old` for a
// sandbox created seconds ago and `2 min` for one created 119 s ago. A box the
// API returns without `created` printed `NaN h old`.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));

function run(t, args, url) {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-list-age-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd: tmpdir(),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      RAYTRACE_HOME: home,
      RAYTRACE_API_KEY: 'test-key',
      RAYTRACE_API_URL: url,
      RAYTRACE_NO_UPDATE_CHECK: '1',
      CI: '1',
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })));
}

test('sandbox list reports an age under a minute as seconds, never 0 min', { timeout: 30000 }, async (t) => {
  const now = Math.floor(Date.now() / 1000);
  const boxes = [
    { id: `rtp-${'1'.repeat(32)}`, name: 'just-made', status: 'running', created: now - 5 },
    { id: `rtp-${'2'.repeat(32)}`, name: 'almost-two-min', status: 'running', created: now - 119 },
    { id: `rtp-${'3'.repeat(32)}`, name: 'undated', status: 'running' },
    { id: `rtp-${'4'.repeat(32)}`, name: 'hours', status: 'stopped', created: now - 3 * 3600 },
  ];
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url.startsWith('/v1/sandboxes') ? boxes : {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const res = await run(t, ['sandbox', 'list'], `http://127.0.0.1:${server.address().port}`);
  assert.equal(res.code, 0, res.stderr);
  const line = (name) => res.stdout.split('\n').find((row) => row.includes(name)) ?? '';

  assert.match(line('just-made'), /\(5 s old\)/, `a 5 s sandbox: ${line('just-made')}`);
  assert.doesNotMatch(res.stdout, /0 min old/);
  assert.match(line('almost-two-min'), /\(1 min old\)/, `a 119 s sandbox: ${line('almost-two-min')}`);
  assert.doesNotMatch(res.stdout, /NaN/);
  assert.doesNotMatch(line('undated'), /old\)/);
  assert.match(line('hours'), /\(3 h old\)/, `a 3 h sandbox: ${line('hours')}`);
});
