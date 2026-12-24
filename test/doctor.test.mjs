import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRunningPid, runningPid } from '../src/proxy-process.mjs';
import { paths } from '../src/paths.mjs';
import { startSandboxBridge } from '../proxy/sandbox-bridge.mjs';
import { sandboxReach } from '../src/lima.mjs';

const freePort = () => new Promise((resolve, reject) => {
  const server = createServer();
  server.on('error', reject);
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close((err) => (err ? reject(err) : resolve(port))); });
});

const tempDir = mkdtempSync(join(tmpdir(), 'raytrace-doctor-test-'));
const oldHome = process.env.RAYTRACE_HOME;
process.env.RAYTRACE_HOME = tempDir;

after(() => {
  rmSync(tempDir, { recursive: true, force: true });
  if (oldHome) process.env.RAYTRACE_HOME = oldHome;
  else delete process.env.RAYTRACE_HOME;
});

test('a sandbox firewall that lets anything but the bridge through is reported', () => {
  const bridge = '-A DOCKER-USER -d 192.168.5.2/32 -i br-raytace -p tcp -m tcp --dport 8799 -j ACCEPT';
  const reject = '-A DOCKER-USER -d 192.168.0.0/16 -i br-raytace -j REJECT --reject-with icmp-port-unreachable';
  assert.deepEqual(sandboxReach(['-N DOCKER-USER', bridge, reject].join('\n')), []);
  assert.deepEqual(sandboxReach([bridge.replace('8799', '8797'), bridge, reject].join('\n')), ['8797']);
  assert.deepEqual(sandboxReach(bridge), ['every local port']);
});

test('checkRunningPid does not delete stale PID file unlike runningPid', () => {
  const stalePid = 99999999; // non-existent PID
  mkdirSync(dirname(paths.proxyPid), { recursive: true });
  writeFileSync(paths.proxyPid, String(stalePid));

  const checked = checkRunningPid();
  assert.equal(checked, null);
  assert.ok(existsSync(paths.proxyPid), 'PID file should still exist after checkRunningPid');

  const removed = runningPid();
  assert.equal(removed, null);
  assert.ok(!existsSync(paths.proxyPid), 'PID file should be deleted after runningPid');
});

test('sandbox bridge serves GET /raytace/identity', async () => {
  const bridgePort = await freePort();
  const bridge = startSandboxBridge({
    dataDir: tempDir,
    port: bridgePort,
    ingest: async () => ({ status: 200, body: { ok: true } })
  });

  try {
    const res = await fetch(`http://127.0.0.1:${bridgePort}/raytace/identity`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.service, 'raytrace-bridge');
    assert.equal(body.version, 1);
  } finally {
    await new Promise((done) => bridge.close(done));
  }
});

test('doctor runs without throwing errors even in an uninitialized environment', (t) => {
  // Doctor should log problems and exit 1 without crashing. A child process
  // keeps its report out of the test runner's own stdout.
  const home = mkdtempSync(join(tmpdir(), 'raytrace-doctor-empty-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
  const env = { ...process.env, RAYTRACE_HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude'), RAYTRACE_BRIDGE_PORT: '0', RAYTRACE_NO_UPDATE_CHECK: '1' };
  delete env.RAYTACE_PORT;
  const run = spawnSync(process.execPath, [cli, 'doctor'], { encoding: 'utf8', env, timeout: 15_000 });
  assert.ifError(run.error);
  assert.equal(run.stderr, '');
  assert.match(run.stdout, /^✓ node\s+/m);
  assert.match(run.stdout, /\d+ problems? found\./);
  assert.equal(run.status, 1, 'Doctor should report problems in empty environment with exit code 1');
});

test('doctor supports both human and --json output modes with matching checks and exit behavior', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-doctor-modes-'));
  const claudeDir = join(home, 'claude');
  mkdirSync(claudeDir, { recursive: true });
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
  });
  const proxyPort = await freePort();
  const bridgePort = await freePort();
  const writeConfig = (pPort) => writeFileSync(join(home, 'config.env'),
    'RAYTACE_PORT=' + pPort + String.fromCharCode(10) + 'RAYTRACE_BRIDGE_PORT=' + bridgePort + String.fromCharCode(10), { mode: 0o600 });

  const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
  const env = { ...process.env, RAYTRACE_HOME: home, CLAUDE_CONFIG_DIR: claudeDir, RAYTRACE_NO_UPDATE_CHECK: '1' };
  delete env.RAYTACE_PORT;
  delete env.RAYTRACE_BRIDGE_PORT;
  const counted = (data) => data.checks.filter((c) => c.ok === false && !c.optional).length;
  const runBoth = (runEnv) => {
    const human = spawnSync(process.execPath, [cli, 'doctor'], { encoding: 'utf8', env: runEnv, timeout: 15_000 });
    const json = spawnSync(process.execPath, [cli, 'doctor', '--json'], { encoding: 'utf8', env: runEnv, timeout: 15_000 });
    assert.ifError(human.error);
    assert.ifError(json.error);
    assert.equal(json.status, human.status);
    assert.equal(json.stderr, '');
    return { human, data: JSON.parse(json.stdout), status: json.status };
  };

  // First run: no config.env. Settings must fail and drive exit 1; the
  // bridge port is pinned through the spawn env (ephemeral) because doctor
  // probes it, while the proxy port falls back to the default (8797) since
  // doctor reads it from config only.
  const first = runBoth({ ...env, RAYTRACE_BRIDGE_PORT: '0' });
  assert.ok(first.data.checks.some((c) => c.label === 'node' && c.ok === true));
  assert.ok(first.data.checks.some((c) => c.label === 'settings' && c.ok === false));
  assert.ok(first.data.checks.some((c) => c.label === 'claude code hook' && c.ok === null));
  assert.equal(first.data.problems, counted(first.data));
  assert.ok(first.data.problems >= 1);
  assert.equal(first.status, 1);
  assert.match(first.data.checks.find((c) => c.label === 'proxy').detail, /(^|[^0-9])8797([^0-9]|$)/);

  const symbol = (ok) => (ok === false ? '✗' : ok === null ? '·' : '✓');
  const humanLines = first.human.stdout.split(String.fromCharCode(10));
  for (const check of first.data.checks) {
    assert.ok(humanLines.some((line) => line.startsWith(symbol(check.ok) + ' ' + check.label.padEnd(22) + ' ' + check.detail)),
      'missing human line for ' + JSON.stringify(check));
    if (check.fix) assert.ok(first.human.stdout.includes('fix: ' + check.fix), 'missing fix for ' + check.label);
  }
  assert.ok(first.human.stdout.includes(first.data.problems + ' problem' + (first.data.problems === 1 ? '' : 's') + ' found.'));

  // Writing config fixes settings (-1 problem). The proxy row may also stop
  // counting when the ambient default port was held by something else, so
  // the expected drop accounts for its counted state in each run.
  writeConfig(proxyPort);
  const second = runBoth(env);
  assert.ok(second.data.checks.some((c) => c.label === 'settings' && c.ok === true));
  assert.match(second.data.checks.find((c) => c.label === 'proxy').detail, new RegExp('(^|[^0-9])' + proxyPort + '([^0-9]|$)'));
  const proxyCounted = (data) => { const c = data.checks.find((x) => x.label === 'proxy'); return c && c.ok === false && !c.optional ? 1 : 0; };
  assert.equal(second.data.problems, first.data.problems - 1 - proxyCounted(first.data) + proxyCounted(second.data));
  assert.equal(second.data.problems, counted(second.data));
  assert.equal(second.status, second.data.problems > 0 ? 1 : 0);
});

for (const port of ['abc', '0', '-1', '65536', null]) {
  test(`doctor reports ${port === null ? 'an unreadable settings file' : `invalid port ${port}`} in both output modes`, (t) => {
    const home = mkdtempSync(join(tmpdir(), 'raytrace-doctor-config-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const config = join(home, 'config.env');
    if (port === null) mkdirSync(config);
    else writeFileSync(config, `RAYTACE_PORT=${port}\n`, { mode: 0o600 });
    const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
    const env = { ...process.env, RAYTRACE_HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude'), RAYTRACE_NO_UPDATE_CHECK: '1' };
    const result = (flags) => spawnSync(process.execPath, [cli, 'doctor', ...flags], {
      encoding: 'utf8', env, timeout: 15_000,
    });
    const json = result(['--json']);
    const human = result([]);
    for (const run of [json, human]) {
      assert.ifError(run.error);
      assert.equal(run.status, 1);
      assert.equal(run.stderr, '');
    }

    const { checks, problems } = JSON.parse(json.stdout);
    const settings = checks.filter(({ label }) => label === 'settings');
    assert.equal(settings.length, 1);
    assert.equal(settings[0].ok, false);
    assert.match(settings[0].detail, port === null ? /malformed config/ : /RAYTACE_PORT.*1 to 65535/);
    if (port !== null) assert.ok(settings[0].detail.includes(JSON.stringify(port)));
    assert.ok(problems >= 1);
    const proxy = checks.find(({ label }) => label === 'proxy');
    assert.equal(proxy.ok, null);
    assert.match(proxy.detail, /skipped/);
    for (const label of ['node', 'sandbox bridge', 'database']) {
      assert.ok(checks.some((check) => check.label === label));
    }
    assert.match(human.stdout, /^✗ settings\s+/m);
    assert.match(human.stdout, /^· proxy\s+skipped/m);
    assert.match(human.stdout, /Local sandboxes/);
    assert.ok(human.stdout.includes(`${problems} problem${problems === 1 ? '' : 's'} found.`));
  });
}
