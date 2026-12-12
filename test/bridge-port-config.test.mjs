import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { skipFakeLimactl } from './helpers.mjs';

const REPO = process.cwd();

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
    s.on('error', reject);
  });
}

async function withIsolatedHome(t, configText) {
  const dir = await mkdtemp(join(tmpdir(), 'raytrace-bridge-port-test-'));
  const dataDir = join(dir, '.raytrace');
  const dashboardDir = join(dir, 'dashboard');
  await mkdir(dataDir, { recursive: true });
  await mkdir(dashboardDir, { recursive: true });
  await writeFile(join(dataDir, 'config.env'), configText, { mode: 0o600 });
  await writeFile(join(dashboardDir, 'index.html'), '<!doctype html>\n');
  // No remove hook here: tests register stop-then-remove as one hook (hooks
  // run in registration order; removing first is EBUSY on win32 while proxy runs).
  const cli = (args, extraEnv = {}) => spawnSync(process.execPath, [join(REPO, 'bin/raytrace.mjs'), ...args], {
    env: { ...process.env, HOME: dir, USERPROFILE: dir, RAYTRACE_HOME: dataDir, RAYTACE_DATA_DIR: dataDir, RAYTACE_DASHBOARD_DIR: dashboardDir, RAYTACE_GVISOR_FORWARDER: '0', ...extraEnv },
    encoding: 'utf8',
    timeout: 10000,
  });
  return { dir, dataDir, cli };
}

test('doctor probes RAYTRACE_BRIDGE_PORT from config.env when proxy is running', async (t) => {
  const proxyPort = await freePort();
  const bridgePort = await freePort();
  const { dir, cli } = await withIsolatedHome(t, `RAYTACE_PORT=${proxyPort}\nRAYTRACE_BRIDGE_PORT=${bridgePort}\nRAYTACE_PROVIDER=native\n`);
  t.after(async () => { cli(['stop']); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  const started = cli(['start']);
  assert.equal(started.status, 0, started.stderr);

  const doc = cli(['doctor', '--json']);
  const parsed = JSON.parse(doc.stdout);
  const bridge = parsed.checks.find((c) => c.label === 'sandbox bridge');
  assert.equal(bridge.ok, true, `expected doctor to find live bridge on :${bridgePort}, got ${JSON.stringify(bridge)}`);
  assert.match(bridge.detail, new RegExp(`:${bridgePort}\\b`));
});

test('sandbox start ensureBridge honors RAYTRACE_BRIDGE_PORT from process.env', { skip: skipFakeLimactl }, async (t) => {
  const proxyPort = await freePort();
  const bridgePort = await freePort();
  const { dir, dataDir, cli } = await withIsolatedHome(t, `RAYTACE_PORT=${proxyPort}\nRAYTACE_PROVIDER=native\n`);
  t.after(async () => { cli(['stop']); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  const PARENT_ID = `rtp-${'b'.repeat(32)}`;
  await writeFile(join(dataDir, 'sandboxes.json'), JSON.stringify({
    [PARENT_ID]: { name: 'box1', root: dir, token: 't'.repeat(48), created: '2026-12-08T00:00:00.000Z' },
  }));
  const binDir = join(dir, 'bin');
  await mkdir(binDir, { recursive: true });
  await writeFile(join(binDir, 'limactl'), `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.2.1'); process.exit(0); }
if (args[0] === 'list') { console.log(args.includes('--json') ? JSON.stringify({ name: 'raytrace', status: 'Running' }) : 'raytrace Running'); process.exit(0); }
const idx = args.indexOf('/opt/raytace/projects.py');
if (idx >= 0) {
  const [act] = args.slice(idx + 1);
  if (act === 'version') console.log(JSON.stringify({ collector: 1, release: 'v1' }));
  else if (act === 'list') console.log(JSON.stringify([{ id: ${JSON.stringify(PARENT_ID)}, status: 'running' }]));
  else console.log('{}');
  process.exit(0);
}
console.log('{}');
`, { mode: 0o700 });

  const started = cli(['start'], { RAYTRACE_BRIDGE_PORT: String(bridgePort) });
  assert.equal(started.status, 0, started.stderr);

  const res = cli(['sandbox', 'start', 'box1'], {
    PATH: `${binDir}${delimiter}${process.env.PATH}`,
    RAYTRACE_LIMACTL: join(binDir, 'limactl'),
    RAYTRACE_BRIDGE_PORT: String(bridgePort),
  });
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stdout, /no sandbox bridge/, `ensureBridge must check env RAYTRACE_BRIDGE_PORT=${bridgePort} instead of 8799`);
});

test('malformed RAYTRACE_BRIDGE_PORT is reported clearly in doctor and fails fast on start', async (t) => {
  const proxyPort = await freePort();
  const { dir, cli } = await withIsolatedHome(t, `RAYTACE_PORT=${proxyPort}\nRAYTRACE_BRIDGE_PORT=notaport\nRAYTACE_PROVIDER=native\n`);
  t.after(async () => { cli(['stop']); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  const doc = cli(['doctor', '--json']);
  const parsed = JSON.parse(doc.stdout);
  const bridge = parsed.checks.find((c) => c.label === 'sandbox bridge');
  assert.equal(bridge.ok, false);
  assert.match(bridge.detail, /RAYTRACE_BRIDGE_PORT.*1 to 65535/);

  const started = cli(['start']);
  assert.equal(started.status, 1);
  assert.match(started.stderr, /RAYTRACE_BRIDGE_PORT.*1 to 65535/);
});
