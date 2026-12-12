import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { localSandboxes } from '../proxy/local-sandboxes.mjs';
import { skipFakeLimactl } from './helpers.mjs';

const REPO = process.cwd();
const PARENT_ID = `rtp-${'a'.repeat(32)}`;

async function setupHarness(t, { failAction = 'set-token' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'raytrace-rollback-test-'));
  const dataDir = join(dir, '.raytrace');
  const binDir = join(dir, 'bin');
  const projDir = join(dir, 'proj');
  await mkdir(dataDir, { recursive: true });
  await mkdir(binDir, { recursive: true });
  await mkdir(projDir, { recursive: true });

  await writeFile(join(dataDir, 'config.env'), 'RAYTACE_PORT=19991\nRAYTRACE_BRIDGE_PORT=0\nRAYTACE_PROVIDER=native\n', { mode: 0o600 });
  const regFile = join(dataDir, 'sandboxes.json');
  await writeFile(regFile, JSON.stringify({
    [PARENT_ID]: { name: 'parent-box', root: projDir, token: 'p'.repeat(48), created: '2026-12-08T00:00:00.000Z' },
  }, null, 2));

  execFileSync('git', ['init'], { cwd: projDir, stdio: 'ignore' });
  await writeFile(join(projDir, 'README.md'), '# demo\n');
  execFileSync('git', ['add', '.'], { cwd: projDir, stdio: 'ignore' });
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=t@t', 'commit', '-m', 'init'], { cwd: projDir, stdio: 'ignore' });

  const stateFile = join(dir, 'vm-state.json');
  await writeFile(stateFile, JSON.stringify({
    failAction,
    failDelete: false,
    containers: [{ id: PARENT_ID, status: 'running', has_env: false }],
    calls: [],
  }));

  const fakeLima = join(binDir, 'limactl');
  await writeFile(fakeLima, `#!${process.execPath}
const fs = require('node:fs');
const file = ${JSON.stringify(stateFile)};
const s = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('limactl version 2.2.1'); process.exit(0); }
if (args[0] === 'list') {
  if (args.includes('--json')) console.log(JSON.stringify({ name: 'raytrace', status: 'Running', dir: '/tmp/lima' }));
  else console.log('raytrace Running');
  process.exit(0);
}
const idx = args.indexOf('/opt/raytace/projects.py');
if (idx >= 0) {
  const rest = args.slice(idx + 1);
  const [action, id] = rest;
  s.calls.push(rest);
  if (action === 'version') {
    fs.writeFileSync(file, JSON.stringify(s));
    console.log(JSON.stringify({ collector: 1, release: 'v1' }));
    process.exit(0);
  }
  if (action === 'create' || action === 'branch') {
    s.containers.push({ id, status: 'created', has_env: false });
    fs.writeFileSync(file, JSON.stringify(s));
    console.log(JSON.stringify({ container_id: 'd'.repeat(64), has_env: false }));
    process.exit(0);
  }
  if (action === 'exec' && s.execResult) {
    fs.writeFileSync(file, JSON.stringify(s));
    console.log(JSON.stringify(s.execResult));
    process.exit(0);
  }
  if (action === s.failAction) {
    fs.writeFileSync(file, JSON.stringify(s));
    console.error('simulated ' + action + ' failure');
    process.exit(1);
  }
  if (action === 'start') {
    const c = s.containers.find((x) => x.id === id);
    if (c) c.status = 'running';
    fs.writeFileSync(file, JSON.stringify(s));
    console.log('{}');
    process.exit(0);
  }
  if (action === 'stop') {
    const c = s.containers.find((x) => x.id === id);
    if (c) c.status = 'exited';
    fs.writeFileSync(file, JSON.stringify(s));
    console.log('{}');
    process.exit(0);
  }
  if (action === 'delete') {
    if (s.failDelete) {
      fs.writeFileSync(file, JSON.stringify(s));
      console.error('simulated delete failure');
      process.exit(1);
    }
    s.containers = s.containers.filter((x) => x.id !== id);
    fs.writeFileSync(file, JSON.stringify(s));
    console.log('{}');
    process.exit(0);
  }
  if (action === 'list') {
    fs.writeFileSync(file, JSON.stringify(s));
    console.log(JSON.stringify(s.containers));
    process.exit(0);
  }
  fs.writeFileSync(file, JSON.stringify(s));
  console.log('{}');
  process.exit(0);
}
console.log('{}');
`, { mode: 0o700 });

  const beforeLima = process.env.RAYTRACE_LIMACTL;
  process.env.RAYTRACE_LIMACTL = fakeLima;
  t.after(async () => {
    if (beforeLima === undefined) delete process.env.RAYTRACE_LIMACTL;
    else process.env.RAYTRACE_LIMACTL = beforeLima;
    await rm(dir, { recursive: true, force: true });
  });

  const vmState = async () => JSON.parse(await readFile(stateFile, 'utf8'));
  const saveVmState = async (next) => writeFile(stateFile, JSON.stringify(next));
  const reg = async () => JSON.parse(await readFile(regFile, 'utf8'));
  const cli = (args, cwd = projDir) => spawnSync(process.execPath, [join(REPO, 'bin/raytrace.mjs'), ...args], {
    cwd,
    env: { ...process.env, HOME: dir, RAYTRACE_HOME: dataDir, RAYTACE_DATA_DIR: dataDir, PATH: `${binDir}${delimiter}${process.env.PATH}`, RAYTRACE_LIMACTL: fakeLima },
    encoding: 'utf8',
    timeout: 10000,
  });
  const createWithoutPreflight = (flags, cwd = projDir) => spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    `import { create } from ${JSON.stringify(pathToFileURL(join(REPO, 'src/sandbox.mjs')).href)}; await create(${JSON.stringify(flags)}, { preflight: async () => {} });`,
  ], {
    cwd,
    env: { ...process.env, HOME: dir, RAYTRACE_HOME: dataDir, RAYTACE_DATA_DIR: dataDir, PATH: `${binDir}${delimiter}${process.env.PATH}`, RAYTRACE_LIMACTL: fakeLima },
    encoding: 'utf8',
    timeout: 10000,
  });

  return { dataDir, projDir, boxes: localSandboxes({ dataDir }), vmState, saveVmState, reg, cli, createWithoutPreflight };
}

test('localSandboxes.branch rolls back container and registry when post-branch setup fails', { skip: skipFakeLimactl }, async (t) => {
  const { boxes, vmState, saveVmState, reg } = await setupHarness(t, { failAction: 'set-token' });

  await assert.rejects(
    () => boxes.branch(PARENT_ID, { name: 'broken-ui-branch' }),
    /simulated set-token failure/,
  );

  const state = await vmState();
  assert.deepEqual(state.containers.map((c) => c.id), [PARENT_ID], 'failed child container must be removed from VM');
  const deleteCall = state.calls.find((c) => c[0] === 'delete');
  assert.ok(deleteCall && deleteCall.includes('--forget-evidence'));
  const registry = await reg();
  assert.deepEqual(Object.keys(registry), [PARENT_ID], 'failed child must be removed from sandboxes.json');

  // Retrying with the same name after the transient error clears succeeds cleanly.
  await saveVmState({ ...state, failAction: null });
  const child = await boxes.branch(PARENT_ID, { name: 'broken-ui-branch' });
  assert.equal(child.name, 'broken-ui-branch');
  assert.equal((await vmState()).containers.length, 2);
});

test('localSandboxes.branch retains registry entry if rollback delete fails', { skip: skipFakeLimactl }, async (t) => {
  const { boxes, vmState, saveVmState, reg } = await setupHarness(t, { failAction: 'enable-claude' });
  await saveVmState({ ...(await vmState()), failDelete: true });

  await assert.rejects(
    () => boxes.branch(PARENT_ID, { name: 'stuck-branch' }),
    /simulated enable-claude failure/,
  );

  const registry = await reg();
  const childIds = Object.keys(registry).filter((id) => id !== PARENT_ID);
  assert.equal(childIds.length, 1, 'entry kept in registry when VM delete fails so destroy can still clean it');
});

test('CLI local sandbox create rolls back container and registry on setup failure and allows name reuse', { skip: skipFakeLimactl }, async (t) => {
  const { vmState, saveVmState, reg, cli, createWithoutPreflight } = await setupHarness(t, { failAction: 'set-token' });

  const failed = createWithoutPreflight({ local: true, name: 'retry-box' });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /simulated set-token failure/);

  const state = await vmState();
  assert.deepEqual(state.containers.map((c) => c.id), [PARENT_ID]);
  assert.deepEqual(Object.keys(await reg()), [PARENT_ID]);

  // Clear failure and verify failed sandbox is gone and name reuse succeeds.
  await saveVmState({ ...state, failAction: null });
  const listed = cli(['sandbox', 'list', '--local']);
  assert.equal(listed.status, 0);
  assert.ok(!listed.stdout.includes('retry-box'), 'failed sandbox must not remain listed');
  const retried = createWithoutPreflight({ local: true, name: 'retry-box' });
  assert.equal(retried.status, 0, retried.stderr);
  assert.equal((await vmState()).containers.length, 2);
});

test('CLI local sandbox branch rolls back container and registry when post-branch setup fails', { skip: skipFakeLimactl }, async (t) => {
  const { vmState, reg, createWithoutPreflight } = await setupHarness(t, { failAction: 'enable-claude' });

  const failed = createWithoutPreflight({ local: true, from: 'parent-box', name: 'retry-branch' });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /simulated enable-claude failure/);

  const state = await vmState();
  assert.deepEqual(state.containers.map((c) => c.id), [PARENT_ID]);
  assert.deepEqual(Object.keys(await reg()), [PARENT_ID]);
  const deleteCall = state.calls.find((c) => c[0] === 'delete');
  assert.ok(deleteCall && deleteCall.includes('--forget-evidence'));
});

test('CLI local sandbox create --connect removes the new sandbox when the clone fails, so the same command can be rerun', { skip: skipFakeLimactl }, async (t) => {
  const { vmState, saveVmState, reg, cli, createWithoutPreflight } = await setupHarness(t, { failAction: null });
  await saveVmState({ ...(await vmState()), execResult: { exit_code: 128, timed_out: false, output: "fatal: repository 'https://github.com/owner/missing.git/' not found\n" } });
  const flags = { local: true, name: 'connect-box', connect: true, repo: 'owner/missing' };

  const failed = createWithoutPreflight(flags);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Could not connect connect-box to GitHub \(owner\/missing\): fatal: repository .* not found/);
  assert.match(failed.stderr, /The new sandbox was removed; your project folder is unchanged\. Run the same command again/);
  const state = await vmState();
  assert.deepEqual(state.containers.map((c) => c.id), [PARENT_ID], 'the half-connected container is removed');
  assert.ok(state.calls.some((c) => c[0] === 'delete' && c.includes('--forget-evidence')));
  assert.deepEqual(Object.keys(await reg()), [PARENT_ID], 'and so is its registry entry');
  assert.ok(!cli(['sandbox', 'list', '--local']).stdout.includes('connect-box'));

  // Once GitHub answers, the very same command succeeds under the same name.
  await saveVmState({ ...(await vmState()), execResult: { exit_code: 0, timed_out: false, output: 'Connected to owner/missing.\n' } });
  const retried = createWithoutPreflight(flags);
  assert.equal(retried.status, 0, retried.stderr);
  assert.match(retried.stdout, /Local sandbox connect-box \(rtp-[a-f0-9]{32}\) is running\. GitHub relay: owner\/missing/);
  assert.equal((await vmState()).containers.length, 2);
});

test('CLI local sandbox create --connect names the sandbox to destroy when the rollback itself fails', { skip: skipFakeLimactl }, async (t) => {
  const { vmState, saveVmState, reg, createWithoutPreflight } = await setupHarness(t, { failAction: null });
  await saveVmState({ ...(await vmState()), failDelete: true, execResult: { exit_code: 128, timed_out: false, output: 'fatal: could not read Username' } });

  const failed = createWithoutPreflight({ local: true, name: 'stuck-connect', connect: true, repo: 'owner/private' });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Could not connect stuck-connect to GitHub \(owner\/private\): fatal: could not read Username/);
  assert.match(failed.stderr, /The new sandbox stuck-connect \(rtp-[a-f0-9]{32}\) could not be removed\. Remove it: raytrace sandbox destroy stuck-connect/);
  const kept = Object.entries(await reg()).filter(([id]) => id !== PARENT_ID);
  assert.equal(kept.length, 1, 'kept in the registry so destroy can still find it');
  assert.equal(kept[0][1].name, 'stuck-connect');
});
