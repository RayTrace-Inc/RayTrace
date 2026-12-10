import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { archiveFromDirectory, buildTarGz } from '../src/index.mjs';

// Unpacks with the system tar, as a sandbox does, and returns { path: contents }.
function extract(archive) {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-sdk-tar-'));
  try {
    writeFileSync(join(dir, 'a.tar.gz'), archive);
    mkdirSync(join(dir, 'out'));
    execFileSync('tar', ['-xzf', join(dir, 'a.tar.gz'), '-C', join(dir, 'out')]);
    const out = join(dir, 'out');
    const names = readdirSync(out, { recursive: true }).filter((name) => statSync(join(out, name)).isFile());
    return Object.fromEntries(names.sort().map((name) => [name.split(sep).join('/'), readFileSync(join(out, name), 'utf8')]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Windows bsdtar cannot extract this pax UTF-8 entry; GNU tar and Python
// tarfile can, and guests unpack these archives — harness limit, not a format bug.
const skipWinTar = process.platform === 'win32' ? 'Windows tar cannot extract pax UTF-8 long names here' : false;

const deep = 'packages/web-dashboard/src/components/analytics/charts/__tests__/RevenueByRegionStackedBarChart.snapshot.test.tsx';

test('names longer than the 100-byte ustar field keep their full path', { skip: skipWinTar }, () => {
  const files = {
    [deep]: 'deep',
    [`${'d'.repeat(120)}/${'f'.repeat(150)}.txt`]: 'no slash fits the prefix field',
    [`資料/${'説明'.repeat(20)}.txt`]: 'utf-8',
    'short.txt': 'short',
  };
  assert.ok(Buffer.byteLength(deep) > 100);
  assert.deepEqual(extract(buildTarGz(files)), files);
});

test('archiveFromDirectory packs a project with a deep path, keeping its mode', () => {
  const root = mkdtempSync(join(tmpdir(), 'raytrace-sdk-proj-'));
  try {
    mkdirSync(join(root, deep, '..'), { recursive: true });
    writeFileSync(join(root, deep), 'deep');
    writeFileSync(join(root, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
    const archive = archiveFromDirectory(root);
    assert.deepEqual(extract(archive), { [deep]: 'deep', 'run.sh': '#!/bin/sh\n' });
    const out = mkdtempSync(join(tmpdir(), 'raytrace-sdk-out-'));
    try {
      writeFileSync(join(out, 'a.tar.gz'), archive);
      execFileSync('tar', ['-xzf', join(out, 'a.tar.gz'), '-C', out]);
      if (process.platform !== 'win32') assert.equal(statSync(join(out, 'run.sh')).mode & 0o777, 0o755);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a long name still cannot escape the archive root', () => {
  assert.throws(() => buildTarGz({ [`${'a'.repeat(120)}/../../etc/passwd`]: 'x' }), /Invalid archive file path/);
});
