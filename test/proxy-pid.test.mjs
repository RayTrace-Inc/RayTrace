import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// paths.mjs reads RAYTRACE_HOME on every use, so this home is the CLI's for these tests.
const home = mkdtempSync(join(tmpdir(), 'raytrace-pid-'));
process.env.RAYTRACE_HOME = home;
writeFileSync(join(home, 'config.env'), 'RAYTACE_PORT=1\n');
const { checkRunningPid, runningPid, stop } = await import('../src/proxy-process.mjs');
const pidFile = join(home, 'run', 'proxy.pid');
mkdirSync(join(home, 'run'), { recursive: true });

const running = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
function spawnIdle(args) {
  const child = spawn(process.execPath, args, { stdio: 'ignore' });
  test.after(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } });
  return child;
}

test.after(() => rmSync(home, { recursive: true, force: true }));

// After a crash or a reboot the pid file stays behind, and its number can
// belong to any other program by then.
test('a pid file naming some other program is stale: stop leaves that program alone', { skip: process.platform === 'win32' }, async () => {
  const other = spawnIdle(['-e', 'setInterval(() => {}, 1000)']);
  await sleep(100);
  writeFileSync(pidFile, `${other.pid}\n`);
  assert.equal(checkRunningPid(), null);
  assert.equal(existsSync(pidFile), true, 'the read-only check leaves the file');
  const result = await stop();
  assert.equal(result.stopped, false);
  assert.equal(existsSync(pidFile), false, 'the stale file is removed');
  await sleep(100);
  assert.equal(running(other.pid), true, 'the other program is still running');
});

test('a pid file naming the RayTrace proxy is still stopped', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-proxy-bin-'));
  test.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'raytace-proxy.mjs');
  writeFileSync(script, 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000);\n');
  const proxy = spawnIdle([script]);
  await sleep(200);
  writeFileSync(pidFile, `${proxy.pid}\n`);
  assert.equal(checkRunningPid(), proxy.pid);
  assert.equal(runningPid(), proxy.pid);
  const result = await stop();
  assert.deepEqual(result, { stopped: true, pid: proxy.pid });
  await sleep(100);
  assert.equal(running(proxy.pid), false);
});

// SIGTERM first, then SIGKILL after 5 s: a proxy that does not exit on SIGTERM
// is still stopped (the pid is checked to be the proxy again before SIGKILL).
test('a proxy that ignores SIGTERM is killed', { skip: process.platform === 'win32', timeout: 15_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-proxy-bin-'));
  test.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'raytace-proxy.mjs');
  writeFileSync(script, 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);\n');
  const proxy = spawnIdle([script]);
  await sleep(200);
  writeFileSync(pidFile, `${proxy.pid}\n`);
  const result = await stop();
  assert.deepEqual(result, { stopped: true, pid: proxy.pid });
  await sleep(200);
  assert.equal(running(proxy.pid), false);
  assert.equal(existsSync(pidFile), false);
});
