import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RayTraceSandbox } from '../src/index.mjs';
import { FakeTransport } from './fake-transport.mjs';

const python = process.env.PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
const hasPython = spawnSync(python, ['--version']).status === 0;

const opts = {
  workspace: '/work space', watched: ['/work space/src', '/srv/é'], restricted: ['/home/agent/.ssh'], strip_sudo: true,
  session_id: 'sess-parity', repo: 'https://example.com/fork it.git', branch: "feat/it's",
  raytrace_sid: 'rtp-0123456789abcdef0123456789abcdef', container_id: 'ab'.repeat(32),
  execs: [
    { command: 'echo hi' },
    { command: "python3 -c 'import sys; sys.exit(3)'", call_id: 'call_x', cwd: '/tmp/a b', env: { A: "it's", B: '$HOME' }, user: '1000:1000' },
    { command: 'printf "%s" "$PATH"', user: null },
  ],
};

test('the TypeScript recorder sends the VM the same scripts as the Python one', { skip: !hasPython && 'python3 not found' }, async () => {
  const run = spawnSync(python, ['-I', fileURLToPath(new URL('./fixtures/python_commands.py', import.meta.url)), JSON.stringify(opts)], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const py = JSON.parse(run.stdout);

  const transport = new FakeTransport();
  const rt = new RayTraceSandbox(transport, {
    workspace: opts.workspace, watchedPaths: opts.watched, restrictedPaths: opts.restricted, stripSudo: opts.strip_sudo,
    sessionId: opts.session_id, raytraceRepo: opts.repo, raytraceBranch: opts.branch, agentUser: null,
  });
  rt.raytraceSid = opts.raytrace_sid;
  rt.containerId = opts.container_id;
  await rt.start();
  for (const call of opts.execs) await rt.exec(call.command, { callId: call.call_id, cwd: call.cwd, env: call.env, user: call.user ?? null });
  await rt.collectorHealthy();
  await rt.stop();

  // The isolation check is the TypeScript adapter's own addition; everything else must match.
  const ts = transport.commands.map((c) => c.command).filter((command) => !command.includes('ISOLATION_OK'));
  assert.equal(ts.length, py.commands.length);
  ts.forEach((command, i) => assert.equal(command, py.commands[i], `command ${i} differs`));
  assert.deepEqual(Object.fromEntries(transport.writes.map((w) => [w.path, w.data.toString('utf8')])), py.writes);
});
