// #38 step 2: limactl from native Windows runs inside the WSL2 distribution.
import test from 'node:test';
import assert from 'node:assert/strict';
import { downloadWslLima, findWslLima, toWslPath, wslLimaArgs, wslLimaCommand } from '../src/wsl-lima.mjs';
import { formatVmSetupError, limaInvocation } from '../src/local-sandbox.mjs';
import { limactlCall, limactlCallFor } from '../proxy/local-sandboxes.mjs';

/** A fake spawnSync for wsl.exe that records each call and answers from `reply(argv)`. */
function fakeWsl(reply) {
  const calls = [];
  const run = (command, argv) => {
    calls.push([command, ...argv]);
    return { status: 0, stdout: Buffer.from(''), stderr: Buffer.from(''), ...reply(argv) };
  };
  return { run, calls };
}
const wslpath = fakeWsl((argv) => (argv[3] === 'wslpath'
  ? { stdout: Buffer.from(`/mnt/${argv[5][0].toLowerCase()}/${argv[5].slice(3).replace(/\\/g, '/')}\n`) }
  : {}));

test('a Windows path is translated by the distribution, keeping the /. that limactl copy -r needs', () => {
  const { run, calls } = wslpath;
  assert.equal(toWslPath('Ubuntu', 'D:\\3rd year\\rt\\worker\\sandbox\\lima.yaml', run), '/mnt/d/3rd year/rt/worker/sandbox/lima.yaml');
  assert.equal(toWslPath('Ubuntu', 'D:\\3rd year\\rt\\worker\\sandbox/.', run), '/mnt/d/3rd year/rt/worker/sandbox/.');
  // The suffix is taken off before wslpath sees it, and the call never goes through a shell.
  assert.deepEqual(calls.at(-1), ['wsl.exe', '-d', 'Ubuntu', '--exec', 'wslpath', '-u', 'D:\\3rd year\\rt\\worker\\sandbox']);
  assert.throws(() => toWslPath('Ubuntu', 'C:\\x', () => ({ status: 1, stdout: Buffer.alloc(0) })), /Could not translate C:\\x into a path inside Ubuntu/);
});

test('only Windows paths among limactl arguments are translated', () => {
  const args = wslLimaArgs('Ubuntu', '/home/u/.raytrace/lima/2.2.1/bin/limactl',
    ['copy', '-r', 'C:\\rt\\worker\\sandbox/.', 'raytrace:/tmp/raytrace-sandbox-source/'], wslpath.run);
  assert.deepEqual(args, ['-d', 'Ubuntu', '--exec', '/home/u/.raytrace/lima/2.2.1/bin/limactl',
    'copy', '-r', '/mnt/c/rt/worker/sandbox/.', 'raytrace:/tmp/raytrace-sandbox-source/']);
  const shell = wslLimaArgs('Ubuntu', 'limactl', ['shell', '--workdir', '/', 'raytrace', 'sudo', 'python3', '/opt/raytace/projects.py', 'list'], wslpath.run);
  assert.deepEqual(shell.slice(4), ['shell', '--workdir', '/', 'raytrace', 'sudo', 'python3', '/opt/raytace/projects.py', 'list']);
});

test('limactl runs directly on macOS and Linux, and through wsl.exe on Windows', () => {
  assert.deepEqual(limaInvocation(['list'], { binary: '/usr/local/bin/limactl' }), { command: '/usr/local/bin/limactl', args: ['list'], options: {} });
  const call = limaInvocation(['list'], { binary: '/home/u/limactl', distribution: 'Ubuntu' }, (distribution, binary, args) => ['-d', distribution, '--exec', binary, ...args]);
  assert.deepEqual(call, { command: 'wsl.exe', args: ['-d', 'Ubuntu', '--exec', '/home/u/limactl', 'list'], options: { windowsHide: true } });
});

test('the proxy runs limactl through wsl.exe on Windows too: the dashboard and evidence forwarding poll the VM', () => {
  const wrap = (distribution, binary, args) => ['-d', distribution, '--exec', binary, ...args];
  assert.deepEqual(limactlCallFor({ binary: '/home/u/.raytrace/lima/2.2.1/bin/limactl', distribution: 'Ubuntu' }, ['list'], wrap),
    ['wsl.exe', ['-d', 'Ubuntu', '--exec', '/home/u/.raytrace/lima/2.2.1/bin/limactl', 'list'], { windowsHide: true }]);
  assert.deepEqual(limactlCallFor({ binary: '/opt/homebrew/bin/limactl' }, ['list']), ['/opt/homebrew/bin/limactl', ['list'], {}]);
  assert.deepEqual(limactlCallFor(null, ['list']), ['limactl', ['list'], {}]);
  // A fake limactl the tests point at is still run as it is.
  const before = process.env.RAYTRACE_LIMACTL;
  process.env.RAYTRACE_LIMACTL = '/tmp/fake-limactl';
  try { assert.deepEqual(limactlCall(['list']), ['/tmp/fake-limactl', ['list'], {}]); }
  finally { if (before === undefined) delete process.env.RAYTRACE_LIMACTL; else process.env.RAYTRACE_LIMACTL = before; }
});

const probe = (lines) => fakeWsl(() => ({ stdout: Buffer.from(lines.join('\n')) }));

test('Lima is found inside the distribution: the user\'s own when recent enough, else RayTrace\'s', () => {
  const options = { version: '2.2.1', minimum: [2, 0] };
  const own = probe(['arch=x86_64', 'own=/usr/local/bin/limactl', 'ownver=limactl version 2.1.0', 'managed=/home/u/.raytrace/lima/2.2.1/bin/limactl']);
  assert.deepEqual(findWslLima('Ubuntu', { ...options, run: own.run }),
    { distribution: 'Ubuntu', arch: 'x86_64', binary: '/usr/local/bin/limactl', version: '2.1.0', source: 'installed' });
  // The pinned version goes in as $1, not into the script text.
  assert.deepEqual(own.calls[0].slice(1, 5), ['-d', 'Ubuntu', '--exec', 'sh']);
  assert.equal(own.calls[0].at(-1), '2.2.1');

  const managed = probe(['arch=x86_64', 'own=/usr/bin/limactl', 'ownver=limactl version 1.0.6', 'managed=/home/u/.raytrace/lima/2.2.1/bin/limactl', 'managedver=limactl version 2.2.1']);
  assert.deepEqual(findWslLima('Ubuntu', { ...options, run: managed.run }),
    { distribution: 'Ubuntu', arch: 'x86_64', binary: '/home/u/.raytrace/lima/2.2.1/bin/limactl', version: '2.2.1', source: 'managed', old: '1.0.6' });

  const none = probe(['arch=aarch64', 'own=', 'managed=/home/u/.raytrace/lima/2.2.1/bin/limactl']);
  assert.deepEqual(findWslLima('Ubuntu', { ...options, run: none.run }), { distribution: 'Ubuntu', arch: 'aarch64', binary: null, old: undefined });
  assert.equal(findWslLima('Ubuntu', { ...options, run: () => ({ status: 1 }) }), null);
});

test('Lima is downloaded inside the distribution and checked against the pinned checksum there', () => {
  const said = [];
  const ok = fakeWsl(() => ({ stdout: Buffer.from('/home/u/.raytrace/lima/2.2.1/bin/limactl\n') }));
  const found = downloadWslLima('Ubuntu', { version: '2.2.1', release: ['Linux-x86_64', 'abc123'], say: (line) => said.push(line), run: ok.run });
  assert.deepEqual(found, { distribution: 'Ubuntu', binary: '/home/u/.raytrace/lima/2.2.1/bin/limactl', version: '2.2.1', source: 'managed' });
  // Version, release name and checksum are arguments of the script, never spliced into it.
  assert.deepEqual(ok.calls[0].slice(-4), ['sh', '2.2.1', 'Linux-x86_64', 'abc123']);
  assert.match(ok.calls[0].at(-5), /sha256sum -c/);
  assert.match(said.join('\n'), /into Ubuntu[\s\S]*inside Ubuntu/);

  const mismatch = () => ({ status: 3, stdout: Buffer.alloc(0), stderr: Buffer.from('checksum mismatch') });
  assert.throws(() => downloadWslLima('Ubuntu', { version: '2.2.1', release: ['Linux-x86_64', 'abc'], say() {}, run: mismatch }), /did not match its pinned checksum/);
  const offline = () => ({ status: 6, stdout: Buffer.alloc(0), stderr: Buffer.from('curl: (6) Could not resolve host: github.com') });
  assert.throws(() => downloadWslLima('Ubuntu', { version: '2.2.1', release: ['Linux-x86_64', 'abc'], say() {}, run: offline }), /Could not download Lima into Ubuntu: curl: \(6\)/);
  assert.throws(() => downloadWslLima('Ubuntu', { version: '2.2.1', release: null, say() {} }), /no Lima release for this distribution's CPU/);
});

test('recovery advice names the limactl a Windows user can actually run', () => {
  const command = wslLimaCommand({ distribution: 'Ubuntu 24.04', binary: '/home/u/.raytrace/lima/2.2.1/bin/limactl' });
  assert.equal(command, 'wsl -d "Ubuntu 24.04" --exec /home/u/.raytrace/lima/2.2.1/bin/limactl');
  const advice = formatVmSetupError({ status: 'Stopped', limactlCmd: command });
  assert.match(advice, /wsl -d "Ubuntu 24\.04" --exec \/home\/u\/\.raytrace\/lima\/2\.2\.1\/bin\/limactl delete --force raytrace/);
  // A plain path with spaces is still quoted as before.
  assert.match(formatVmSetupError({ status: 'Stopped', limactlCmd: 'C:\\Program Files\\lima\\limactl' }), /"C:\\\\Program Files\\\\lima\\\\limactl" delete --force/);
});
