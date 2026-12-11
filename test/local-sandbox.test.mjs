import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ambiguousLocalSandboxMessage, formatStorageBytes, formatVmSetupError, logsChoice, missingLocalSandboxMessage, readLocalStorage, storage, vmProgressStage } from '../src/local-sandbox.mjs';

test('vmProgressStage extracts readable setup milestones and ignores noise', () => {
  assert.equal(vmProgressStage('INFO[0002] Attempting to download the image from https://...'), 'downloading base Ubuntu image');
  assert.equal(vmProgressStage('INFO[0045] Waiting for the essential requirement 1 of 4: "ssh"'), 'booting VM and waiting for SSH');
  assert.equal(vmProgressStage('Building local sandbox container image...'), 'building local sandbox image');
  assert.equal(vmProgressStage('random debug line'), null);
});

test('local storage reports shared filesystem capacity and excludes reserved blocks from percentage', () => {
  const observed = { path: '/var/lib/docker', total_bytes: 1000, used_bytes: 600, available_bytes: 300 };
  const result = readLocalStorage({ status: () => 'Running', run: () => ({ stdout: JSON.stringify(observed) }) });
  assert.deepEqual(result, { ...observed, usage_percent: 67 });
});

test('local storage refuses stopped VMs, unreadable Docker roots, and invalid filesystem results', () => {
  let ran = false;
  assert.throws(() => readLocalStorage({ status: () => 'Stopped', run: () => { ran = true; } }), /VM is not running/);
  assert.equal(ran, false);
  assert.throws(() => readLocalStorage({ status: () => 'Running', run: () => { throw new Error('docker unavailable'); } }), /Cannot read Docker storage/);
  for (const stdout of [
    'not json',
    JSON.stringify({ path: 'relative', total_bytes: 10, used_bytes: 2, available_bytes: 4 }),
    JSON.stringify({ path: '/data', total_bytes: 0, used_bytes: 0, available_bytes: 0 }),
    JSON.stringify({ path: '/data', total_bytes: 10, used_bytes: 7, available_bytes: 4 }),
    JSON.stringify({ path: '/data', total_bytes: Number.MAX_SAFE_INTEGER + 1, used_bytes: 0, available_bytes: 0 }),
  ]) {
    assert.throws(() => readLocalStorage({ status: () => 'Running', run: () => ({ stdout }) }), /invalid filesystem storage data/i);
  }
});

test('local storage command renders readable GiB and machine-readable byte values', () => {
  const messages = [];
  const run = () => ({ stdout: JSON.stringify({ path: '/var/lib/docker', total_bytes: 3 * 1024 ** 3, used_bytes: 1024 ** 3, available_bytes: 1024 ** 3 }) });
  const human = storage({ status: () => 'Running', run, write: (line) => messages.push(line) });
  assert.equal(human.usage_percent, 50);
  assert.match(messages.join('\n'), /shared, not per-sandbox/);
  assert.match(messages.join('\n'), /3\.00 GiB/);

  messages.length = 0;
  const json = storage({ json: true, status: () => 'Running', run, write: (line) => messages.push(line) });
  assert.deepEqual(JSON.parse(messages[0]), json);
  assert.equal(json.total_bytes, 3 * 1024 ** 3);
  assert.equal(formatStorageBytes(3 * 1024 ** 3 / 2), '1.50 GiB');
});

test('sandbox storage requires --local and accepts no sandbox operand', () => {
  for (const [args, expected] of [
    [['sandbox', 'storage'], /local sandboxes only/],
    [['sandbox', 'storage', '--local', 'extra'], /unexpected argument/],
  ]) {
    const result = spawnSync(process.execPath, ['bin/raytrace.mjs', ...args], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, expected);
  }
});

test('formatVmSetupError includes doctor, log file, timeout note, and half-created VM reset', () => {
  const broken = formatVmSetupError({
    action: 'start',
    vmName: 'raytrace',
    status: 'Broken',
    logFile: '/tmp/raytrace/logs/sandbox-vm.log',
    limactlCmd: '/Users/demo/.raytrace/lima/2.2.1/bin/limactl',
  });
  assert.match(broken, /broken state/i);
  assert.match(broken, /raytrace doctor/);
  assert.match(broken, /sandbox-vm\.log/);
  assert.match(broken, /\/Users\/demo\/\.raytrace\/lima\/2\.2\.1\/bin\/limactl delete --force raytrace/);

  const timedOut = formatVmSetupError({
    action: 'start',
    vmName: 'raytrace',
    status: 'Stopped',
    logFile: '/tmp/sandbox-vm.log',
    detail: 'last log line',
    timedOut: true,
  });
  assert.match(timedOut, /timed out/i);
  assert.match(timedOut, /last log line/);
  assert.match(timedOut, /limactl delete --force raytrace && raytrace sandbox create --local/);
});

test('a missing local sandbox name is quoted before the list command', () => {
  assert.equal(
    missingLocalSandboxMessage('my-box'),
    'No local sandbox named "my-box". List them with: raytrace sandbox list --local',
  );
});

test('an ambiguous local sandbox message names the list command separately', () => {
  assert.equal(
    ambiguousLocalSandboxMessage(),
    'More than one local sandbox. Name one with: raytrace sandbox list --local',
  );
});

test('logsChoice reads --delete-logs / --keep-logs and refuses both together', () => {
  assert.equal(logsChoice({ 'delete-logs': true }), true);
  assert.equal(logsChoice({ 'keep-logs': true }), false);
  assert.equal(logsChoice({}), null);
  assert.throws(() => logsChoice({ 'delete-logs': true, 'keep-logs': true }), /Pick one: --delete-logs or --keep-logs\./);
});

test('sandbox destroy with both --delete-logs and --keep-logs exits 2 before any sandbox lookup', () => {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-destroy-flags-'));
  try {
    const run = spawnSync(process.execPath, ['bin/raytrace.mjs', 'sandbox', 'destroy', 'demo', '--delete-logs', '--keep-logs', '--yes'],
      { encoding: 'utf8', env: { ...process.env, RAYTRACE_HOME: home } });
    assert.equal(run.status, 2);
    assert.match(run.stderr, /Pick one: --delete-logs or --keep-logs\./);
    assert.doesNotMatch(run.stderr, /No local sandbox|not found/i);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('a damaged local sandbox registry stops the CLI without replacing its contents', () => {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-registry-'));
  const file = join(home, 'sandboxes.json');
  try {
    for (const text of ['{"rtp-incomplete":', '[]', 'null']) {
      writeFileSync(file, text);
      const run = spawnSync(process.execPath, ['bin/raytrace.mjs', 'sandbox', 'list', '--local'], {
        encoding: 'utf8', env: { ...process.env, RAYTRACE_HOME: home, RAYTRACE_NO_UPDATE_CHECK: '1' },
      });
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /Invalid local sandbox registry/);
      assert.equal(readFileSync(file, 'utf8'), text);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('a missing local sandbox registry is a valid empty state', () => {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-registry-'));
  try {
    const run = spawnSync(process.execPath, ['bin/raytrace.mjs', 'sandbox', 'list', '--local'], {
      encoding: 'utf8', env: { ...process.env, RAYTRACE_HOME: home, RAYTRACE_NO_UPDATE_CHECK: '1' },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /no local sandboxes/i);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('an unreadable registry is reported instead of treated as empty', () => {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-registry-'));
  try {
    mkdirSync(join(home, 'sandboxes.json'));
    const run = spawnSync(process.execPath, ['bin/raytrace.mjs', 'sandbox', 'list', '--local'], {
      encoding: 'utf8', env: { ...process.env, RAYTRACE_HOME: home, RAYTRACE_NO_UPDATE_CHECK: '1' },
    });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /Cannot read local sandbox registry/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
