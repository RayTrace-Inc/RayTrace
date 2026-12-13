import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { delimiter, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWsl, parseWslDistributions, parseWslProbe, windowsWslAdvice, wslPreflight } from '../src/windows-wsl.mjs';

const list = (text) => () => ({ status: 0, stdout: Buffer.from(text, 'utf16le') });

test('WSL diagnostics decode Windows output and ignore Docker Desktop internal distributions', () => {
  assert.equal(decodeWsl(Buffer.from('Ubuntu\r\n', 'utf16le')), 'Ubuntu\r\n');
  assert.equal(decodeWsl(Buffer.from('Übuntu\r\n', 'utf16le')), 'Übuntu\r\n');
  assert.deepEqual(parseWslDistributions(Buffer.from('  NAME              STATE           VERSION\r\n* docker-desktop    Running         2\r\n  Ubuntu 24.04      Stopped         2\r\n  Legacy            Stopped         1\r\n', 'utf16le')),
    [{ name: 'Ubuntu 24.04', version: 2, default: false }, { name: 'Legacy', version: 1, default: false }]);
  assert.match(windowsWslAdvice(list('  NAME             STATE       VERSION\r\n* docker-desktop   Running     2\r\n')).fix, /install -d Ubuntu/);
});

test('WSL diagnostics distinguish version 1, version 2, and failed probes', () => {
  const header = '  NAME          STATE     VERSION\n';
  assert.match(windowsWslAdvice(list(`${header}  Ubuntu        Stopped   1\n`)).fix, /set-version/);
  assert.match(windowsWslAdvice(list(`${header}  Ubuntu        Running   2\n`)).detail, /Ubuntu/);
  assert.match(windowsWslAdvice(() => ({ status: 1, stdout: Buffer.alloc(0) })).detail, /could not be listed/);
  assert.match(windowsWslAdvice(() => ({ error: new Error('ENOENT') })).fix, /wsl --status/);
  const noDistros = Buffer.from('Windows Subsystem for Linux has no installed distributions.\r\nUse \'wsl.exe --install <Distro>\' to install.\r\n', 'utf16le');
  for (const probe of [{ status: -1, stdout: noDistros }, { status: 1, stderr: noDistros }]) {
    const advice = windowsWslAdvice(() => probe);
    assert.match(advice.detail, /No usable Linux distribution detected/);
    assert.match(advice.fix, /wsl --install -d Ubuntu/);
  }
});

test('native Windows local create without a usable WSL2 refuses before a Lima download, with the fix', { skip: process.platform !== 'win32' }, () => {
  // Only node and git on PATH: wsl.exe (System32) is left off, so the result
  // does not depend on this machine's WSL.
  const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
  const git = spawnSync('where', ['git'], { encoding: 'utf8' }).stdout.split(/\r?\n/)[0];
  const env = { ...process.env, RAYTRACE_NO_UPDATE_CHECK: '1' };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key];
  env.Path = [dirname(process.execPath), git ? dirname(git) : ''].filter(Boolean).join(delimiter);
  const result = spawnSync(process.execPath, [cli, 'sandbox', 'create', '--local', '--yes'], { encoding: 'utf8', timeout: 30000, env });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not ready for local sandboxes/);
  assert.match(result.stderr, /WSL2 Linux distribution/);
  assert.match(result.stderr, /wsl --status|wsl --install/);
  assert.doesNotMatch(result.stdout, /Downloading Lima/);
});

test('the default WSL2 distribution is picked, else the first WSL2 one', () => {
  const header = '  NAME          STATE     VERSION\n';
  assert.equal(windowsWslAdvice(list(`${header}  Debian        Stopped   2\n* Ubuntu        Running   2\n`)).distribution, 'Ubuntu');
  assert.equal(windowsWslAdvice(list(`${header}* Legacy        Stopped   1\n  Debian        Stopped   2\n`)).distribution, 'Debian');
  assert.equal(windowsWslAdvice(list(`${header}  Legacy        Stopped   1\n`)).distribution, undefined);
});

const probed = (text, status = 0) => {
  const calls = [];
  const run = (command, args) => { calls.push([command, ...args]); return { status, stdout: Buffer.from(text) }; };
  return { run, calls };
};
const byLabel = (rows) => Object.fromEntries(rows.map((row) => [row.label, row]));

test('inside WSL2: what is there passes, what is missing says how to fix it', () => {
  const ready = probed('arch=x86_64\nqemu=/usr/bin/qemu-system-x86_64\nkvm=ok\nnetwork=mirrored\nlima=/home/me/.raytrace/lima/2.2.1/bin/limactl\n');
  assert.ok(wslPreflight('Ubuntu', ready.run).every((row) => row.ok === true));
  // One read-only call, run by sh itself: `wsl --` would let the login shell expand the probe first.
  assert.deepEqual(ready.calls[0].slice(0, 6), ['wsl.exe', '-d', 'Ubuntu', '--exec', 'sh', '-c']);

  const rows = byLabel(wslPreflight('Ubuntu 24.04', probed('arch=x86_64\nqemu=\nkvm=denied\nnetwork=nat\nlima=\n').run));
  assert.equal(rows['wsl qemu'].ok, false);
  assert.match(rows['wsl qemu'].fix, /wsl -d "Ubuntu 24.04" -- sudo apt install -y qemu-system-x86 qemu-utils/);
  assert.equal(rows['wsl kvm'].ok, false);
  // Run inside the distribution: neither PowerShell nor a quoted $USER expands it right from Windows.
  assert.match(rows['wsl kvm'].fix, /^in Ubuntu 24.04 \(wsl -d "Ubuntu 24.04"\), run sudo usermod -aG kvm \$USER; then wsl --shutdown$/);
  assert.equal(rows['wsl networking'].ok, null);
  assert.match(rows['wsl networking'].fix, /networkingMode=mirrored/);
  assert.equal(rows['wsl lima'].ok, null);
  assert.match(rows['wsl lima'].detail, /downloads it there/);
});

test('inside WSL2: QEMU is looked up for the machine it runs on, and the fix names that package', () => {
  // dash (Ubuntu's sh) stops `command -v a b` after the first name, so the probe asks for one name.
  const ready = probed('arch=aarch64\nqemu=/usr/bin/qemu-system-aarch64\nkvm=ok\nnetwork=mirrored\nlima=/l\n');
  const rows = byLabel(wslPreflight('Ubuntu', ready.run));
  assert.equal(rows['wsl qemu'].ok, true);
  assert.equal(rows['wsl qemu'].detail, '/usr/bin/qemu-system-aarch64');
  assert.match(ready.calls[0].at(-1), /command -v qemu-system-\$m 2>/);
  assert.doesNotMatch(ready.calls[0].at(-1), /command -v \S+ \S+ 2>/);

  const arm = byLabel(wslPreflight('Ubuntu', probed('arch=aarch64\nqemu=\nkvm=ok\nnetwork=mirrored\nlima=/l\n').run));
  assert.match(arm['wsl qemu'].fix, /sudo apt install -y qemu-system-arm qemu-utils$/);
  const other = byLabel(wslPreflight('Ubuntu', probed('arch=riscv64\nqemu=\nkvm=ok\nnetwork=mirrored\nlima=/l\n').run));
  assert.match(other['wsl qemu'].fix, /sudo apt install -y qemu-system qemu-utils$/);
});

test('inside WSL2: no /dev/kvm is a warning, an unknown mode and a silent distribution are not failures', () => {
  const rows = byLabel(wslPreflight('Ubuntu', probed('qemu=/usr/bin/qemu-system-x86_64\nkvm=missing\nnetwork=\nlima=\n').run));
  assert.equal(rows['wsl kvm'].ok, null);
  assert.match(rows['wsl networking'].detail, /unknown/);
  for (const silent of [probed('', 1), probed('Welcome to Ubuntu\n'), { run: () => ({ error: new Error('timeout') }) }]) {
    const [row] = wslPreflight('Ubuntu', silent.run);
    assert.equal(row.ok, null);
    assert.match(row.detail, /did not answer/);
  }
  assert.deepEqual(parseWslProbe(Buffer.from('qemu=/q\r\nkvm=ok\r\n', 'utf16le')), { qemu: '/q', kvm: 'ok' });
});
