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
import { doctor } from '../src/commands.mjs';
import { sandboxReach } from '../src/lima.mjs';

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
  const bridgePort = 18799;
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

test('doctor runs without throwing errors even in an uninitialized environment', async () => {
  // Doctor should log problems and set exitCode without crashing or throwing
  const origExitCode = process.exitCode;
  try {
    await doctor();
    assert.equal(process.exitCode, 1, 'Doctor should report problems in empty environment with exitCode 1');
  } finally {
    process.exitCode = origExitCode;
  }
});

test('doctor supports both human and --json output modes with matching checks and exit behavior', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-doctor-modes-'));
  const claudeDir = join(home, 'claude');
  mkdirSync(claudeDir, { recursive: true });
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
  });
  const freePort = () => new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close((err) => (err ? reject(err) : resolve(port))); });
  });
  // Pin ports in config.env: doctor probes the configured ports, so ambient
  // listeners on the defaults (8797/8799) must not be able to shift counts.
  const proxyPort = await freePort();
  const bridgePort = await freePort();
  const writeConfig = (pPort) => writeFileSync(join(home, 'config.env'),
    'RAYTACE_PORT=' + pPort + String.fromCharCode(10) + 'RAYTRACE_BRIDGE_PORT=' + bridgePort + String.fromCharCode(10), { mode: 0o600 });
  writeConfig(proxyPort);

  const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
  const env = { ...process.env, RAYTRACE_HOME: home, CLAUDE_CONFIG_DIR: claudeDir, RAYTRACE_NO_UPDATE_CHECK: '1' };
  delete env.RAYTACE_PORT;
  delete env.RAYTRACE_BRIDGE_PORT;
  const cliHuman = spawnSync(process.execPath, [cli, 'doctor'], { encoding: 'utf8', env, timeout: 15_000 });
  const cliJson = spawnSync(process.execPath, [cli, 'doctor', '--json'], { encoding: 'utf8', env, timeout: 15_000 });
  assert.ifError(cliHuman.error);
  assert.ifError(cliJson.error);
  assert.equal(cliJson.status, cliHuman.status);
  assert.equal(cliJson.stderr, '');
  const cliData = JSON.parse(cliJson.stdout);
  assert.ok(cliData.checks.some((c) => c.label === 'node' && c.ok === true));
  assert.ok(cliData.checks.some((c) => c.label === 'settings' && c.ok === true));
  assert.ok(cliData.checks.some((c) => c.label === 'claude code hook' && c.ok === null));
  assert.equal(cliData.problems, cliData.checks.filter((c) => c.ok === false && !c.optional).length);
  assert.equal(cliJson.status, cliData.problems > 0 ? 1 : 0);
  assert.match(cliData.checks.find((c) => c.label === 'proxy').detail, new RegExp('\\b' + proxyPort + '\\b'));

  const symbol = (ok) => (ok === false ? '✗' : ok === null ? '·' : '✓');
  const humanLines = cliHuman.stdout.split(String.fromCharCode(10));
  for (const check of cliData.checks) {
    assert.ok(humanLines.some((line) => line.startsWith(symbol(check.ok) + ' ' + check.label.padEnd(22) + ' ' + check.detail)),
      'missing human line for ' + JSON.stringify(check));
    if (check.fix) assert.ok(cliHuman.stdout.includes('fix: ' + check.fix), 'missing fix for ' + check.label);
  }
  if (cliData.problems) assert.ok(cliHuman.stdout.includes(cliData.problems + ' problem' + (cliData.problems === 1 ? '' : 's') + ' found.'));
  else assert.ok(cliHuman.stdout.includes('No problems found.'));

  // Changing the pinned proxy port is reflected in both modes, counts unchanged.
  const proxyPort2 = await freePort();
  writeConfig(proxyPort2);
  const fixedHuman = spawnSync(process.execPath, [cli, 'doctor'], { encoding: 'utf8', env, timeout: 15_000 });
  const fixedJson = spawnSync(process.execPath, [cli, 'doctor', '--json'], { encoding: 'utf8', env, timeout: 15_000 });
  assert.ifError(fixedHuman.error);
  assert.ifError(fixedJson.error);
  assert.equal(fixedJson.status, fixedHuman.status);
  const fixedData = JSON.parse(fixedJson.stdout);
  assert.ok(fixedData.checks.some((c) => c.label === 'settings' && c.ok === true));
  assert.match(fixedData.checks.find((c) => c.label === 'proxy').detail, new RegExp('\\b' + proxyPort2 + '\\b'));
  assert.equal(fixedData.problems, cliData.problems);
  assert.equal(fixedJson.status, fixedData.problems > 0 ? 1 : 0);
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
