import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { crowding, DEFAULT_LOCAL_SIZE, DEFAULT_VM, describeSize, hostLeft, largestSize, localSize, lowDisk, sizeFlags, vmFlags, vmFor } from '../src/local-size.mjs';
import { beginResize, failResize, noteResize, resizeState } from '../src/vm-resize.mjs';
import { skipFakeLimactl } from './helpers.mjs';

const mac = { cpus: 8, memoryMib: 16384 };
const small = { cpus: 4, memoryMib: 8192 };

test('the VM and default sizes match what lima.yaml and the core use', async () => {
  const yaml = await readFile('worker/sandbox/lima.yaml', 'utf8');
  assert.equal(Number(/^cpus: (\d+)$/m.exec(yaml)[1]), DEFAULT_VM.cpus);
  assert.equal(Number(/^memory: (\d+)GiB$/m.exec(yaml)[1]) * 1024, DEFAULT_VM.memoryMib);
  const core = await readFile('worker/sandbox/core/mechanics.py', 'utf8');
  const [, cpus, memory] = /def __init__\(self, cpus='(\d+)', memory='(\d+)g'/.exec(core);
  assert.deepEqual(DEFAULT_LOCAL_SIZE, { cpus: Number(cpus), memoryMib: Number(memory) * 1024 });
});

test('a size is named, or given exactly, or left alone', () => {
  assert.equal(localSize({}, { machine: mac }), null);
  assert.deepEqual(localSize({ size: 'Large' }, { machine: mac }), { cpus: 4, memoryMib: 8192 });
  assert.deepEqual(localSize({ cpus: '1.5', memory: '3g' }, { machine: mac }), { cpus: 1.5, memoryMib: 3072 });
  for (const [text, mib] of [['3', 3072], ['1536m', 1536], ['2 GiB', 2048], ['1.5GB', 1536]]) {
    assert.equal(localSize({ memory: text }, { machine: mac }).memoryMib, mib, text);
  }
  // One alone keeps the other at the base: the default, or a branch's parent.
  assert.deepEqual(localSize({ cpus: '4' }, { machine: mac }), { cpus: 4, memoryMib: 2048 });
  assert.deepEqual(localSize({ cpus: '4' }, { machine: mac, base: { cpus: 1, memoryMib: 6144 } }), { cpus: 4, memoryMib: 6144 });
});

test('sizes that make no sense, or that this machine cannot give, are usage errors', () => {
  const refused = (flags, pattern, machine = mac) => assert.throws(() => localSize(flags, { machine }), (error) => {
    assert.match(error.message, pattern); assert.equal(error.exitCode, 2); return true;
  });
  refused({ size: 'huge' }, /Choose one of: small, medium, large/);
  refused({ size: 'constructor' }, /Invalid sandbox size/);
  refused({ size: 'small', cpus: '2' }, /Pick one/);
  for (const cpus of ['0', '0.1', '-1', '2 --x', 'two', '']) refused({ cpus }, /Invalid --cpus/);
  for (const memory of ['0x10', '4t', '-1g', '2g,', '']) refused({ memory }, /Invalid --memory/);
  refused({ memory: '100m' }, /at least 512m/);
  refused({ cpus: '9' }, /the most is 8 cores, 11 GB/);
  refused({ memory: '12g' }, /the most is 8 cores, 11 GB/);
  // On an 8 GB machine the default VM still counts, and nothing larger does.
  assert.deepEqual(localSize({ size: 'small' }, { machine: small }), { cpus: 1, memoryMib: 2048 });
  refused({ size: 'medium' }, /the most is 4 cores, 3 GB/, small);
});

test('the VM grows only when it must, and never shrinks', () => {
  assert.equal(vmFor({ cpus: 1, memoryMib: 2048 }), null);
  assert.equal(vmFor({ cpus: 4, memoryMib: 3072 }), null);
  assert.deepEqual(vmFor({ cpus: 2, memoryMib: 4096 }), { cpus: 4, memoryMib: 5120 });
  assert.deepEqual(vmFor({ cpus: 4.5, memoryMib: 2048 }), { cpus: 5, memoryMib: 4096 });
  assert.equal(vmFor({ cpus: 4, memoryMib: 8192 }, { cpus: 6, memoryMib: 10240 }), null);
  assert.deepEqual(vmFor({ cpus: 8, memoryMib: 2048 }, { cpus: 6, memoryMib: 10240 }), { cpus: 8, memoryMib: 10240 });
});

test('sizes as people, limactl and projects.py read them', () => {
  assert.equal(describeSize({ cpus: 1, memoryMib: 2048 }), '1 core, 2 GB');
  assert.equal(describeSize({ cpus: 1.5, memoryMib: 1536 }), '1.5 cores, 1.5 GB');
  assert.deepEqual(vmFlags({ cpus: 4, memoryMib: 5120 }), ['--cpus', '4', '--memory', '5']);
  assert.deepEqual(sizeFlags({ cpus: 4, memoryMib: 8192 }), ['--cpus', '4', '--memory', '8192m']);
  assert.deepEqual(sizeFlags(null), []);
});

test('a shared disk that is running out is worth a word, and a full one says what fails', () => {
  const MB = 1024 ** 2;
  assert.equal(lowDisk(3072 * MB), null);
  assert.equal(lowDisk(undefined), null);
  assert.match(lowDisk(2048 * MB), /has 2 GB left\. Delete files .*raytrace sandbox destroy <name>/);
  assert.match(lowDisk(700 * MB), /has 700 MB left/);
  assert.match(lowDisk(0), /is full: commands that write files will fail/);
});

test('sandboxes that could together outgrow the VM are warned about', () => {
  const GB = 1024 ** 3;
  assert.equal(crowding([2 * GB], DEFAULT_VM), null);
  assert.equal(crowding([GB, 2 * GB], DEFAULT_VM), null);
  assert.match(crowding([2 * GB, 2 * GB], DEFAULT_VM), /The 2 running sandboxes may use up to 4 GB together, and the VM has about 3 GB/);
  assert.equal(crowding([null, undefined], DEFAULT_VM), null);
});

test('what a VM leaves the machine is said, and flagged when it is little', () => {
  const on = (gib) => hostLeft(DEFAULT_VM, { cpus: 4, memoryMib: gib * 1024 });
  assert.deepEqual(on(16), { little: false, text: "The VM may use up to 4 GB of this machine's 16 GB, leaving 12 GB for your other programs." });
  assert.equal(on(8).little, false);
  assert.equal(on(7.7).little, false);
  assert.match(on(4).text, /leaving 0 GB .* That is little/);
  assert.match(on(3).text, /leaving 0 GB/);
});

// ------------------------------------------------------- the CLI, against a fake VM

const PARENT = `rtp-${'a'.repeat(32)}`;

/** A home with one local sandbox, and a limactl that keeps its VM in a file. */
async function harness(t, { vm = { status: 'Running', cpus: 4, gib: 4 }, containers, fail = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'raytrace-local-size-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [data, bin, project] = ['.raytrace', 'bin', 'proj'].map((name) => join(dir, name));
  for (const folder of [data, bin, project]) await mkdir(folder);
  await writeFile(join(data, 'config.env'), 'RAYTACE_PORT=19993\nRAYTRACE_BRIDGE_PORT=0\nRAYTACE_PROVIDER=native\n', { mode: 0o600 });
  await writeFile(join(data, 'sandboxes.json'), JSON.stringify({ [PARENT]: { name: 'busy', root: project, token: 'p'.repeat(48), created: '2026-12-08T00:00:00.000Z' } }));
  execFileSync('git', ['init', '-q'], { cwd: project });
  await writeFile(join(project, 'README.md'), '# demo\n');
  execFileSync('git', ['add', '.'], { cwd: project });
  const state = join(dir, 'vm.json');
  // Lima's settings file is the truth about the size, as in Lima: putting it back undoes an edit.
  const settings = join(dir, 'vm dir', 'lima.yaml');
  await mkdir(join(dir, 'vm dir'));
  await writeFile(settings, JSON.stringify({ cpus: vm.cpus, gib: vm.gib }));
  await writeFile(state, JSON.stringify({ vm, fail, calls: [], containers: containers ?? [{ id: PARENT, status: 'running', cpus: 2, memory_bytes: 2 * 1024 ** 3 }] }));
  await writeFile(join(bin, 'limactl'), `#!${process.execPath}
const fs = require('node:fs');
const file = ${JSON.stringify(state)};
const s = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
const settings = ${JSON.stringify(settings)};
const size = JSON.parse(fs.readFileSync(settings, 'utf8'));
const done = (out = '') => { fs.writeFileSync(file, JSON.stringify(s)); if (out) console.log(out); process.exit(0); };
if (args[0] === '--version') done('limactl version 2.2.1');
if (args[0] === 'list') done(!s.vm.status ? '' : args.join(' ').includes('.Dir') ? 'raytrace ' + require('node:path').dirname(settings) : args.join(' ').includes('CPUs') ? 'raytrace ' + size.cpus + ' ' + size.gib * 1024 ** 3 : 'raytrace ' + s.vm.status);
const broke = (why) => { fs.writeFileSync(file, JSON.stringify(s)); console.error(why); process.exit(1); };
const value = (flag) => Number(args[args.indexOf(flag) + 1]);
if (['stop', 'edit', 'start'].includes(args[0])) {
  s.calls.push(args);
  if (args[0] === 'edit' && s.vm.status === 'Running') { console.error('cannot edit a running instance'); process.exit(1); }
  if (args[0] === 'edit' && s.fail.edit) broke('edit refused');
  if (args.includes('--cpus')) fs.writeFileSync(settings, JSON.stringify({ cpus: value('--cpus'), gib: value('--memory') }));
  // A VM that will not start: at the larger size only, or at any.
  if (args[0] === 'start' && (s.fail.start === 'always' || (s.fail.start && size.gib > 4))) { if (s.fail.halfUp) s.vm = { status: s.fail.halfUp, hung: true }; broke('VZ would not start'); }
  if (args.includes('--force') && s.fail.force) broke('cannot stop it');
  if (args[0] === 'stop') for (const c of s.containers) c.status = 'exited';
  if (args[0] !== 'edit') s.vm = { status: args[0] === 'stop' ? 'Stopped' : 'Running' };
  done();
}
const at = args.indexOf('/opt/raytace/projects.py');
if (at < 0 && s.vm.hung) broke('ssh: connection refused');
if (at < 0) done();
const rest = args.slice(at + 1);
if (rest[0] === 'list') done(JSON.stringify(s.containers));
s.calls.push(rest);
if (rest[0] === 'disk') done(JSON.stringify({ total_bytes: 30 * 1024 ** 3, available_bytes: s.fail.disk ? 0 : 20 * 1024 ** 3 }));
if (s.fail.disk && ['create', 'branch'].includes(rest[0])) broke('RayTrace: The disk all local sandboxes share has 300 MB left. Nothing was created.');
if (s.fail.create && rest[0] === 'create') { s.containers.push({ id: rest[1], status: 'created' }); broke('docker cp failed'); }
if (rest[0] === 'delete') s.containers = s.containers.filter((c) => c.id !== rest[1]);
if (rest[0] === 'create' || rest[0] === 'branch') { s.containers.push({ id: rest[1], status: 'created' }); done('{"has_env":false}'); }
done('{}');
`, { mode: 0o700 });
  // On Linux the CLI first checks for QEMU and /dev/kvm, which CI does not give
  // access to. Nothing here starts a VM.
  for (const name of ['qemu-system-x86_64', 'qemu-system-aarch64']) await writeFile(join(bin, name), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const kvm = join(dir, 'kvm-stub.mjs');
  await writeFile(kvm, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const { accessSync } = fs;
fs.accessSync = (path, mode) => (path === '/dev/kvm' ? undefined : accessSync(path, mode));
syncBuiltinESMExports();
`);
  const NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(kvm).href}`.trim();
  const env = { ...process.env, NODE_OPTIONS, HOME: dir, RAYTRACE_HOME: data, PATH: `${bin}${delimiter}${process.env.PATH}`, RAYTRACE_NO_UPDATE_CHECK: '1' };
  return {
    run: (...args) => {
      const result = spawnSync(process.execPath, [join(process.cwd(), 'bin/raytrace.mjs'), 'sandbox', ...args], { cwd: project, env, encoding: 'utf8', input: '' });
      return { code: result.status, out: `${result.stdout}${result.stderr}` };
    },
    /** One MCP tool call against a server of its own. */
    tool: async (name, args) => {
      const server = spawn(process.execPath, [join(process.cwd(), 'bin/raytrace.mjs'), 'mcp'], { cwd: project, env, stdio: ['pipe', 'pipe', 'ignore'] });
      const send = (id, method, params) => server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      try {
        send(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
        send(2, 'tools/call', { name, arguments: args });
        for await (const line of createInterface({ input: server.stdout })) {
          const message = JSON.parse(line);
          if (message.id === 2) return message.result ?? message.error;
        }
        throw new Error('the MCP server ended without an answer');
      } finally { server.kill(); }
    },
    /** growVm itself, answering its question; `during` runs while the question waits. */
    grow: async (during = '') => {
      const script = join(dir, 'grow.mjs');
      await writeFile(script, `import fs from 'node:fs';
import { growVm } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/local-sandbox.mjs')).href)};
const asked = [];

const settings = ${JSON.stringify(settings)};
const change = (edit) => { const s = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8')); edit(s); fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(s)); };
const confirm = async (question) => { asked.push(question); ${during} return true; };
await growVm({ cpus: 4, memoryMib: 5120 }, { confirm, interactive: () => true });
console.log(JSON.stringify(asked));`);
      const result = spawnSync(process.execPath, [script], { cwd: project, env, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout.trim().split('\n').at(-1));
    },
    /** The record of a resize, as another command left or holds it. */
    leave: (record) => writeFile(join(data, 'vm-resize.json'), JSON.stringify({ at: Date.now(), configFile: settings, ...record })),
    unfinished: () => access(join(data, 'vm-resize.json')).then(() => true, () => false),
    /** What fails from here on. */
    failing: async (fail) => { const s = JSON.parse(await readFile(state, 'utf8')); await writeFile(state, JSON.stringify({ ...s, fail })); },
    vm: async () => ({ status: JSON.parse(await readFile(state, 'utf8')).vm.status, ...JSON.parse(await readFile(settings, 'utf8')) }),
    calls: async () => JSON.parse(await readFile(state, 'utf8')).calls,
    boxes: async () => Object.values(JSON.parse(await readFile(join(data, 'sandboxes.json'), 'utf8'))),
    stopProxy: () => spawnSync(process.execPath, [join(process.cwd(), 'bin/raytrace.mjs'), 'stop'], { env }),
  };
}
const names = (calls) => calls.map((call) => call[0]);

// 3.5 GB is more than the default VM leaves, so it needs a machine that can spare a larger one.
const tooSmall = largestSize().memoryMib < 3500 && 'this machine has no memory to spare for a larger VM';
test('a size that needs a larger VM is refused while sandboxes run, unless --resize-vm agrees', { skip: skipFakeLimactl || tooSmall }, async (t) => {
  const cli = await harness(t);
  const asked = ['create', '--local', '--name', 'big', '--memory', '3500m'];
  const refused = cli.run(...asked);
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, /restarts the VM, which stops: busy\. Their files are kept\.[^]*--resize-vm/);
  assert.deepEqual(await cli.calls(), []);
  assert.equal((await cli.boxes()).length, 1);

  const grown = cli.run(...asked, '--resize-vm');
  cli.stopProxy();
  const calls = await cli.calls();
  assert.deepEqual(names(calls).filter((name) => ['stop', 'edit', 'start', 'create'].includes(name)).slice(0, 4), ['stop', 'edit', 'start', 'create'], grown.out);
  assert.deepEqual(calls.find(([name]) => name === 'edit'), ['edit', '--tty=false', '--cpus', '4', '--memory', String((3500 + 1024) / 1024), 'raytrace']);
  assert.deepEqual(calls.find(([name]) => name === 'create').slice(-4), ['--cpus', '2', '--memory', '3500m']);
  assert.match(grown.out, /Stopped with it: busy/);
  assert.deepEqual((await cli.boxes()).find((box) => box.name === 'big').size, { cpus: 2, memoryMib: 3500 });
});

test('a VM that cannot be made larger gets its size back, and says what was stopped', { skip: skipFakeLimactl || tooSmall }, async (t) => {
  for (const [fail, start] of [[{ edit: true }, ['stop', 'edit', 'start']], [{ start: true }, ['stop', 'edit', 'start', 'start']],
    [{ start: true, halfUp: 'Running' }, ['stop', 'edit', 'start', 'stop', 'start']]]) {
    const cli = await harness(t, { fail });
    const { code, out } = cli.run('create', '--local', '--name', 'big', '--memory', '3500m', '--resize-vm');
    assert.equal(code, 1, out);
    assert.match(out, fail.edit ? /edit refused/ : /VZ would not start/);
    assert.match(out, /No sandbox was created\. The VM is running again with its former size\.\nThe attempt stopped: busy\./);
    assert.doesNotMatch(out, /delete --force/);
    assert.deepEqual(names(await cli.calls()).filter((name) => ['stop', 'edit', 'start', 'create'].includes(name)), start, out);
    assert.deepEqual(await cli.vm(), { status: 'Running', cpus: 4, gib: 4 });
    assert.equal((await cli.boxes()).length, 1);
    assert.equal(await cli.unfinished(), false);
  }
});

test('a stopped VM that cannot be made larger keeps its size and stays stopped', { skip: skipFakeLimactl || tooSmall }, async (t) => {
  const cli = await harness(t, { vm: { status: 'Stopped', cpus: 4, gib: 4 }, containers: [], fail: { start: true } });
  const { code, out } = cli.run('create', '--local', '--name', 'big', '--memory', '3500m');
  assert.equal(code, 1, out);
  assert.match(out, /The VM has its former size again\.\n/);
  assert.deepEqual(await cli.vm(), { status: 'Stopped', cpus: 4, gib: 4 });
});

test('when the former VM does not start either, nothing advises deleting it', { skip: skipFakeLimactl || tooSmall }, async (t) => {
  const cli = await harness(t, { fail: { start: 'always' } });
  const { code, out } = cli.run('create', '--local', '--name', 'big', '--memory', '3500m', '--resize-vm');
  assert.equal(code, 1, out);
  assert.match(out, /could not be started again with its former size either[^]*Do not delete it/);
  assert.doesNotMatch(out, /delete --force/);
  // The settings are back all the same, so a later start is at the size that worked.
  assert.deepEqual(await cli.vm(), { status: 'Stopped', cpus: 4, gib: 4 });
  // And an ordinary start that fails names what deleting the VM would cost.
  const started = cli.run('start', 'busy');
  assert.match(started.out, /Do not delete the VM[^]*last resort, this deletes the VM and every file in busy:/);
});

test('a failed resize keeps its record only while the settings differ, and never as one under way', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'raytrace-resize-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const configFile = join(home, 'lima.yaml');
  await writeFile(configFile, 'larger');
  beginResize(home);
  noteResize(home, { configFile, config: 'former', stopped: ['busy'] });
  assert.equal(resizeState(home).active, true);
  failResize(home);
  // This process lives on, as an editor's MCP server would.
  const { active, config, stopped } = resizeState(home);
  assert.deepEqual({ active, config, stopped }, { active: false, config: 'former', stopped: ['busy'] });
  await writeFile(configFile, 'former');
  failResize(home);
  assert.equal(resizeState(home), null);
});

test('former settings that could not be put back are kept, and put back by a later command', { skip: skipFakeLimactl || tooSmall }, async (t) => {
  // Lima may call a VM that did not come up either of these. Neither can be stopped, so nothing is written.
  for (const halfUp of ['Broken', 'Running']) {
    const fail = { start: true, halfUp, force: true };
    const cli = await harness(t, { fail });
    const { code, out } = cli.run('create', '--local', '--name', 'big', '--memory', '3500m', '--resize-vm');
    assert.equal(code, 1, out);
    assert.match(out, /former size could not be put back[^]*settings are saved, and the next command that uses the VM tries again/);
    const { status, gib } = await cli.vm();
    assert.ok(status === halfUp && gib > 4, `${status} ${gib}`);
    assert.equal(await cli.unfinished(), true, halfUp);
    // Still no luck: still kept, and not mistaken for a resize that is under way.
    const again = cli.run('start', 'busy');
    assert.equal(again.code, 1, again.out);
    assert.match(again.out, /former size could not be put back/);
    assert.equal(await cli.unfinished(), true, halfUp);
    await cli.failing({});
    const fixed = cli.run('start', 'busy');
    cli.stopProxy();
    assert.equal(fixed.code, 0, fixed.out);
    assert.match(fixed.out, /did not finish\. The VM has its former size again\./, halfUp);
    assert.equal((await cli.vm()).gib, 4);
    assert.equal(await cli.unfinished(), false, halfUp);
  }
});

test('a sandbox that starts while the question waits is asked about too', { skip: skipFakeLimactl }, async (t) => {
  const once = await (await harness(t)).grow();
  assert.equal(once.length, 1);
  assert.match(once[0], /leaving .* for your other programs\. .*which stops: busy\./);
  const twice = await (await harness(t)).grow(`if (asked.length === 1) change((s) => s.containers.push({ id: 'rtp-${'c'.repeat(32)}', fork_of: '${PARENT}', status: 'running' }));`);
  assert.equal(twice.length, 2);
  assert.match(twice[1], /which stops: busy, a Playground replay of busy\./);
  // One that ended meanwhile needs no second question.
  assert.equal((await (await harness(t)).grow("change((s) => { s.containers = []; });")).length, 1);
});

test('while one command changes the VM, others are refused and nothing is touched', { skip: skipFakeLimactl || tooSmall }, async (t) => {
  const cli = await harness(t);
  await cli.leave({ pid: process.pid });
  for (const args of [['create', '--local', '--name', 'plain'], ['create', '--local', '--name', 'big', '--memory', '3500m', '--resize-vm'], ['start', 'busy']]) {
    const { code, out } = cli.run(...args);
    assert.equal(code, 1, out);
    assert.match(out, /Another raytrace command is changing the size/);
  }
  assert.deepEqual(await cli.calls(), []);
  assert.equal(await cli.unfinished(), true);
  // Held by a process with that id, but for longer than any resize: not that command any more.
  await cli.leave({ pid: process.pid, at: Date.now() - 2 * 60 * 60 * 1000 });
  assert.equal(cli.run('start', 'busy').code, 0);
  cli.stopProxy();
  assert.equal(await cli.unfinished(), false);
});

const gone = spawnSync(process.execPath, ['-e', '']).pid;
test('a resize that was killed part-way is put right by the next command', { skip: skipFakeLimactl }, async (t) => {
  const former = JSON.stringify({ cpus: 4, gib: 4 });
  // Killed after the edit, with the VM down.
  const down = await harness(t, { vm: { status: 'Stopped', cpus: 8, gib: 64 }, fail: { start: true } });
  await down.leave({ pid: gone, config: former, stopped: ['busy'] });
  const started = down.run('start', 'busy');
  down.stopProxy();
  assert.equal(started.code, 0, started.out);
  assert.match(started.out, /did not finish\. The VM has its former size again\.\nIt may have stopped: busy\./);
  assert.deepEqual(await down.vm(), { status: 'Running', cpus: 4, gib: 4 });
  assert.equal(await down.unfinished(), false);

  // Killed once the larger VM had started: that is the size it keeps.
  const up = await harness(t, { vm: { status: 'Running', cpus: 4, gib: 6 } });
  await up.leave({ pid: gone, config: former, stopped: ['busy'] });
  assert.equal(up.run('start', 'busy').code, 0);
  up.stopProxy();
  assert.deepEqual(await up.vm(), { status: 'Running', cpus: 4, gib: 6 });

  // Killed before it touched anything.
  const early = await harness(t);
  await early.leave({ pid: gone });
  const plain = early.run('start', 'busy');
  early.stopProxy();
  assert.equal(plain.code, 0, plain.out);
  assert.doesNotMatch(plain.out, /did not finish|may have stopped/);
});

test('another command that grew the VM while the question waited is taken into account', { skip: skipFakeLimactl }, async (t) => {
  const enough = await harness(t);
  await enough.grow('fs.writeFileSync(settings, JSON.stringify({ cpus: 4, gib: 8 }));');
  assert.deepEqual(names(await enough.calls()).filter((name) => ['stop', 'edit', 'start'].includes(name)), []);
  // More memory but fewer cores than asked for: neither is given up.
  const partly = await harness(t);
  await partly.grow('fs.writeFileSync(settings, JSON.stringify({ cpus: 2, gib: 8 }));');
  assert.deepEqual(await partly.vm(), { status: 'Running', cpus: 4, gib: 8 });
  assert.equal(await partly.unfinished(), false);
});

test('a size the VM already has room for leaves the VM alone, and no size changes nothing', { skip: skipFakeLimactl }, async (t) => {
  const cli = await harness(t);
  const small = cli.run('create', '--local', '--name', 'little', '--size', 'small');
  const plain = cli.run('create', '--local', '--name', 'plain');
  cli.stopProxy();
  const calls = await cli.calls();
  assert.ok(!names(calls).includes('edit') && !calls.some((call) => call[0] === 'stop' && call[1] === 'raytrace'), small.out);
  const made = calls.filter(([name]) => name === 'create');
  assert.deepEqual(made[0].slice(-4), ['--cpus', '1', '--memory', '2048m'], small.out);
  assert.ok(!made[1].includes('--cpus'), plain.out);
  assert.match(small.out, /Size: 1 core, 2 GB\./);
  assert.match(plain.out, /Size: 2 cores, 2 GB\./);
});

test('a local branch may name a size, and keeps its parent\'s otherwise', { skip: skipFakeLimactl }, async (t) => {
  const cli = await harness(t);
  cli.run('create', '--from', 'busy', '--local', '--name', 'same');
  const other = cli.run('create', '--from', 'busy', '--local', '--name', 'other', '--cpus', '1');
  cli.stopProxy();
  const [same, sized] = (await cli.calls()).filter(([name]) => name === 'branch');
  assert.ok(!same.includes('--cpus'));
  assert.deepEqual(sized.slice(2), ['--cpus', '1', '--memory', '2048m'], other.out);
});

test('list shows each size and which sandbox ran out of memory', { skip: skipFakeLimactl }, async (t) => {
  const cli = await harness(t, { containers: [{ id: PARENT, status: 'exited', cpus: 1, memory_bytes: 512 * 1024 ** 2, out_of_memory: true }] });
  assert.match(cli.run('list', '--local').out, /busy\s+stopped\s+rtp-a{32}  1 core, 0\.5 GB  ran out of memory/);
});

test('sizing flags in the wrong place are refused before anything happens', { skip: skipFakeLimactl }, async (t) => {
  const cli = await harness(t);
  for (const [args, pattern] of [
    [['create', '--cpus', '2'], /--cpus: local sandboxes only/],
    [['create', '--resize-vm'], /--resize-vm: local sandboxes only/],
    [['create', '--from', `rtp-${'b'.repeat(32)}`, '--memory', '4g'], /--memory: local sandboxes only/],
    [['start', 'busy', '--size', 'large'], /keeps the size it was created with/],
    [['create', '--local', '--size', 'huge'], /Invalid sandbox size/],
  ]) {
    const { code, out } = cli.run(...args);
    assert.equal(code, 2, out);
    assert.match(out, pattern);
  }
  assert.deepEqual(await cli.calls(), []);
});

test('the MCP tools size local sandboxes, and refuse exact sizes in the cloud', { skip: skipFakeLimactl }, async (t) => {
  const cli = await harness(t);
  const cloud = await cli.tool('create_sandbox', { cpus: 2 });
  assert.equal(cloud.isError, true);
  assert.match(cloud.content[0].text, /cpus and memory_gb apply to local sandboxes only/);
  const made = await cli.tool('create_sandbox', { local: true, name: 'tooled', cpus: 1, memory_gb: 1.5, connect: false });
  const child = await cli.tool('branch_sandbox', { parent: 'busy', name: 'kid', size: 'small' });
  cli.stopProxy();
  const calls = await cli.calls();
  assert.deepEqual(calls.find(([name]) => name === 'create')?.slice(-4), ['--cpus', '1', '--memory', '1536m'], made.content?.[0]?.text);
  assert.deepEqual(calls.find(([name]) => name === 'branch')?.slice(2), ['--cpus', '1', '--memory', '2048m'], child.content?.[0]?.text);
});

test('a full disk refuses a new sandbox in its own words, and is mentioned on start and connect', { skip: skipFakeLimactl }, async (t) => {
  const cli = await harness(t, { fail: { disk: true } });
  for (const args of [['create', '--local', '--name', 'one'], ['create', '--from', 'busy', '--name', 'kid']]) {
    const { code, out } = cli.run(...args);
    assert.equal(code, 1, out);
    assert.match(out, /The disk all local sandboxes share has 300 MB left\. Nothing was created\./);
    assert.doesNotMatch(out, /limactl|RayTrace: The disk/);
  }
  const started = cli.run('start', 'busy');
  cli.stopProxy();
  assert.equal(started.code, 0, started.out);
  assert.match(started.out, /Note: The disk all local sandboxes share is full/);
});

test('a new sandbox says how big its project is, and leaves nothing in the VM when it fails', { skip: skipFakeLimactl }, async (t) => {
  const cli = await harness(t, { fail: { create: true } });
  const { code, out } = cli.run('create', '--local', '--name', 'one');
  assert.equal(code, 1, out);
  assert.match(out, /docker cp failed/);
  const calls = await cli.calls();
  const made = calls.find(([name]) => name === 'create');
  assert.equal(made[made.indexOf('--needs') + 1], String('# demo\n'.length));
  assert.ok(calls.some(([name, id]) => name === 'delete' && id === made[1]), JSON.stringify(calls));
});
