import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decodeWsl, parseWslDistributions, selectWsl2Distro, toWslPath, windowsWslAdvice } from '../src/windows-wsl.mjs';
import { LIMA_VERSION, canDownload, findLima } from '../src/lima.mjs';
import { buildLimactlInvocation } from '../src/local-sandbox.mjs';

const list = (text) => () => ({ status: 0, stdout: Buffer.from(text, 'utf16le') });

test('WSL diagnostics decode Windows output and ignore Docker Desktop internal distributions', () => {
  assert.equal(decodeWsl(Buffer.from('Ubuntu\r\n', 'utf16le')), 'Ubuntu\r\n');
  assert.equal(decodeWsl(Buffer.from('Übuntu\r\n', 'utf16le')), 'Übuntu\r\n');
  assert.deepEqual(parseWslDistributions(Buffer.from('  NAME              STATE           VERSION\r\n* docker-desktop    Running         2\r\n  Ubuntu 24.04      Stopped         2\r\n  Legacy            Stopped         1\r\n', 'utf16le')),
    [{ name: 'Ubuntu 24.04', version: 2 }, { name: 'Legacy', version: 1 }]);
  assert.match(windowsWslAdvice(list('  NAME             STATE       VERSION\r\n* docker-desktop   Running     2\r\n')).fix, /install -d Ubuntu/);
});

test('WSL diagnostics distinguish version 1, version 2, and failed probes', () => {
  const header = '  NAME          STATE     VERSION\n';
  assert.match(windowsWslAdvice(list(`${header}  Ubuntu        Stopped   1\n`)).fix, /set-version/);
  assert.match(windowsWslAdvice(list(`${header}  Ubuntu        Running   2\n`)).detail, /Ubuntu/);
  assert.match(windowsWslAdvice(() => ({ status: 1, stdout: Buffer.alloc(0) })).detail, /could not be listed/);
  assert.match(windowsWslAdvice(() => ({ error: new Error('ENOENT') })).fix, /wsl --status/);
});

test('native Windows local create refuses before a Lima download with actionable guidance', { skip: process.platform !== 'win32' }, () => {
  const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'sandbox', 'create', '--local', '--yes'], {
    encoding: 'utf8', timeout: 30000, env: { ...process.env, RAYTRACE_NO_UPDATE_CHECK: '1' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Native Windows cannot run the local sandbox VM/);
  assert.match(result.stderr, /WSL2|wsl --/);
});

test('selectWsl2Distro prefers default v2 distro and ignores docker-desktop and v1', () => {
  const output = Buffer.from([
    '  NAME              STATE           VERSION',
    '* docker-desktop    Running         2',
    '  Legacy            Stopped         1',
    '  Debian            Stopped         2',
    '  Ubuntu            Running         2',
  ].join('\r\n'), 'utf16le');
  assert.deepEqual(selectWsl2Distro(() => ({ status: 0, stdout: output })), {
    name: 'Debian',
    version: 2,
    isDefault: false,
  });

  const withDefault = Buffer.from([
    '  NAME              STATE           VERSION',
    '  Debian            Stopped         2',
    '* Ubuntu            Running         2',
  ].join('\r\n'), 'utf16le');
  assert.deepEqual(selectWsl2Distro(() => ({ status: 0, stdout: withDefault })), {
    name: 'Ubuntu',
    version: 2,
    isDefault: true,
  });
});

test('toWslPath translates Windows drive paths to /mnt/<drive> and preserves POSIX paths', () => {
  assert.equal(toWslPath('C:\\Users\\dev\\raytrace\\lima.yaml'), '/mnt/c/Users/dev/raytrace/lima.yaml');
  assert.equal(toWslPath('D:/Projects/app/'), '/mnt/d/Projects/app');
  assert.equal(toWslPath('/home/dev/.raytrace/lima'), '/home/dev/.raytrace/lima');
});

test('findLima and canDownload detect WSL2 Lima installations on win32', () => {
  const wslList = Buffer.from('  NAME      STATE     VERSION\r\n* Ubuntu    Running   2\r\n', 'utf16le');
  const runInstalled = (bin, args) => {
    if (bin === 'wsl.exe' && args[0] === '--list') return { status: 0, stdout: wslList };
    if (bin === 'wsl.exe' && args[3] === 'limactl') return { status: 0, stdout: 'limactl version 2.2.1\n' };
    return { status: 1, stdout: '' };
  };
  assert.equal(canDownload({ platform: 'win32', run: runInstalled }), true);
  assert.deepEqual(findLima({ platform: 'win32', run: runInstalled }), {
    binary: 'limactl',
    version: '2.2.1',
    source: 'installed',
    wslDistro: 'Ubuntu',
  });

  const runManaged = (bin, args) => {
    if (bin === 'wsl.exe' && args[0] === '--list') return { status: 0, stdout: wslList };
    if (bin === 'wsl.exe' && args[3] === 'limactl') return { status: 1, stdout: '' };
    if (bin === 'wsl.exe' && args[3] === 'sh') return { status: 0, stdout: '/home/ubuntu' };
    if (bin === 'wsl.exe' && args[3] === `/home/ubuntu/.raytrace/lima/${LIMA_VERSION}/bin/limactl`) {
      return { status: 0, stdout: `limactl version ${LIMA_VERSION}\n` };
    }
    return { status: 1, stdout: '' };
  };
  assert.deepEqual(findLima({ platform: 'win32', run: runManaged }), {
    binary: `/home/ubuntu/.raytrace/lima/${LIMA_VERSION}/bin/limactl`,
    version: LIMA_VERSION,
    source: 'managed',
    old: undefined,
    wslDistro: 'Ubuntu',
  });
});

test('buildLimactlInvocation wraps limactl with wsl.exe when wslDistro is set', () => {
  assert.deepEqual(
    buildLimactlInvocation(['start', '--name', 'raytrace'], { binary: '/home/u/.raytrace/lima/2.2.1/bin/limactl', wslDistro: 'Ubuntu' }),
    {
      command: 'wsl.exe',
      args: ['-d', 'Ubuntu', '--', '/home/u/.raytrace/lima/2.2.1/bin/limactl', 'start', '--name', 'raytrace'],
      windowsHide: true,
    },
  );
  assert.deepEqual(
    buildLimactlInvocation(['shell', 'raytrace'], { binary: 'limactl', wslDistro: 'Ubuntu' }, { inherit: true }),
    {
      command: 'wsl.exe',
      args: ['-d', 'Ubuntu', '--', 'limactl', 'shell', 'raytrace'],
      windowsHide: false,
    },
  );
  assert.deepEqual(
    buildLimactlInvocation(['list'], { binary: '/usr/local/bin/limactl' }),
    {
      command: '/usr/local/bin/limactl',
      args: ['list'],
      windowsHide: false,
    },
  );
});
