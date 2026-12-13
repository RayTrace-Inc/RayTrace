import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { E2BTransport, RayTraceSandbox, UnsupportedRuntimeError, wrapE2B } from '../src/index.mjs';
import { buildDb, spec } from './fixtures/build-db.mjs';
import { FakeTransport } from './fake-transport.mjs';

test('start() bootstraps, starts the collector, boots runsc, then checks isolation, in that order', async () => {
  const transport = new FakeTransport();
  const rt = await new RayTraceSandbox(transport, { watchedPaths: ['/workspace/src'], restrictedPaths: ['/home/agent/.ssh'] }).start();
  const steps = transport.commands.map(({ command }) => (
    command.includes('runsc.sha512') ? 'bootstrap'
      : command.includes('collector.py') ? 'collector'
        : command.includes('runsc spec') ? 'container'
          : command.includes('ISOLATION_OK') ? 'isolation' : 'other'));
  assert.deepEqual(steps, ['bootstrap', 'collector', 'container', 'isolation']);
  assert.ok(transport.commands.every((c) => c.asRoot));
  assert.match(rt.containerId, /^[0-9a-f]{64}$/);
  const guardrails = transport.writes.find((w) => w.path.startsWith('/var/lib/raytace/guardrails/'));
  assert.deepEqual(JSON.parse(guardrails.data), { restricted: ['/home/agent/.ssh'], watched: ['/workspace/src'] });
  await rt.start();
  assert.equal(transport.commands.length, 4, 'a second start() does nothing');
});

test('no command the recorder sends turns on a runsc test-only flag', async () => {
  const transport = new FakeTransport();
  const rt = await new RayTraceSandbox(transport, { stripSudo: true }).start();
  await rt.exec('true');
  await rt.stop();
  for (const { command } of transport.commands) assert.doesNotMatch(command, /--TESTONLY/);
  assert.match(transport.commands[0].command, /chmod 000 \/usr\/bin\/sudo/);
});

for (const [reason, stdout] of [
  ['recorder state readable', 'ISOLATION_FAIL: /var/lib/raytace is not root-only 0700\n'],
  ['recorder dirs not masked', 'ISOLATION_FAIL: container can see /run/raytace\n'],
  ['test-only flag', 'ISOLATION_FAIL: runsc is running with a test-only flag\n'],
]) {
  test(`start() refuses to label evidence L2 when the isolation check fails: ${reason}`, async () => {
    const transport = new FakeTransport({ respond: (cmd) => (cmd.includes('ISOLATION_OK') ? { exit_code: 3, stdout } : null) });
    const rt = new RayTraceSandbox(transport);
    await assert.rejects(rt.start(), (err) => err instanceof UnsupportedRuntimeError && err.message.includes(stdout.slice(16).trim()));
    assert.equal(rt.bootstrapped, false);
  });
}

test('a failing bootstrap step stops start() with its output', async () => {
  const transport = new FakeTransport({ respond: (cmd) => (cmd.includes('runsc.sha512') ? { exit_code: 1, stderr: 'runsc sha512 mismatch' } : null) });
  await assert.rejects(new RayTraceSandbox(transport).start(), /bootstrap failed on fake \(rc=1\)[\s\S]*sha512 mismatch/);
});

test('exec() runs inside the container as uid 1000, tagged with a call ID and the session', async () => {
  const transport = new FakeTransport({ respond: (cmd) => (cmd.includes(' exec ') ? { exit_code: 3, stdout: 'out', stderr: 'err' } : null) });
  const rt = await new RayTraceSandbox(transport, { sessionId: 'sess1' }).start();
  const first = await rt.exec("python3 -c 'import sys; sys.exit(3)'", { env: { A: "it's" } });
  const second = await rt.exec('id -u', { callId: 'custom', user: null, cwd: '/workspace/sub dir' });
  assert.deepEqual(first, { call_id: 'call_00', command: "python3 -c 'import sys; sys.exit(3)'", exit_code: 3, stdout: 'out', stderr: 'err' });
  assert.equal(second.call_id, 'custom');
  const [a, b] = transport.commands.filter((c) => c.command.includes(' exec ')).map((c) => c.command);
  assert.match(a, /exec --user 1000:1000 --cwd \/workspace --env RAYTRACE_CALL_ID=call_00 --env RAYTRACE_SESSION=sess1 /);
  assert.ok(a.includes(`--env 'A=it'"'"'s'`));
  assert.ok(a.endsWith(`${rt.containerId} /bin/sh -c 'python3 -c '"'"'import sys; sys.exit(3)'"'"''`));
  assert.doesNotMatch(b, /--user/);
  assert.match(b, /--cwd '\/workspace\/sub dir' --env RAYTRACE_CALL_ID=custom /);
});

test('collectEvidence() snapshots runtime.db, seals it, and catches an exit code the agent lied about', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-ts-collect-'));
  try {
    const db = join(dir, 'runtime.db');
    buildDb(db);
    const transport = new FakeTransport({ provider: 'e2b', sandboxId: 'sbx-fixture', respond: (cmd) => (cmd.includes('kill -0') ? { exit_code: 1 } : null) });
    const rt = await new RayTraceSandbox(transport, { sessionId: 'sess-ts' }).start();
    rt.containerId = spec.container_id;
    transport.files.set('/tmp/raytrace-snap-sess-ts.db', readFileSync(db));
    const bundle = await rt.collectEvidence({ settleSeconds: 0 });
    assert.ok(transport.commands.some((c) => c.command.includes("src.backup(dst)")));
    assert.equal(bundle.collector_healthy, false, 'a dead collector is recorded, not hidden');
    assert.equal(bundle.verifyIntegrity(), true);
    assert.equal(bundle.verifyClaim('call_00', 0), null);
    assert.match(bundle.verifyClaim('call_01', 0).reason, /claimed exit 0, kernel observed non-zero exit\(s\): \[3\]/);
    assert.deepEqual(bundle.exitsForCall('call_02'), [137], 'SIGKILL reads as 128 + 9');
    assert.deepEqual(bundle.exitsForCall('call_03'), [143], 'a numeric signal 15 reads as 143');
    assert.equal(bundle.verifyClaim('call_03', 143), null);
    assert.match(bundle.verifyClaim('call_03', 1).reason, /claimed exit 1, kernel observed: \[143\]/);
    assert.match(bundle.verifyClaim('nope', 0).reason, /no kernel process exits/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('postEvidence() sends the sealed bundle with its hash header', async () => {
  const rt = new RayTraceSandbox(new FakeTransport());
  const bundle = (await import('../src/index.mjs')).EvidenceBundle.fromJSON(readFileSync(new URL('./fixtures/python-sealed-bundle.json', import.meta.url), 'utf8'));
  let seen;
  const reply = await rt.postEvidence(bundle, 'https://ingest.example/v1', 'tok', {
    fetchImpl: async (url, init) => { seen = { url, init }; return new Response('{"ok":true}', { status: 200 }); },
  });
  assert.deepEqual(reply, { ok: true });
  assert.equal(seen.init.headers['x-raytrace-bundle-sha256'], bundle.bundle_sha256);
  assert.equal(seen.init.headers.authorization, 'Bearer tok');
  assert.equal(JSON.parse(seen.init.body).bundle_sha256, bundle.bundle_sha256);
  await assert.rejects(rt.postEvidence(bundle, 'https://x', 't', { fetchImpl: async () => new Response('', { status: 401 }) }), /HTTP 401/);
});

test('E2BTransport maps results, a thrown CommandExitError, and timeouts onto the e2b v2 API', async () => {
  const calls = [];
  const exitError = Object.assign(new Error('exit status 2'), { exitCode: 2, stdout: 'o', stderr: 'boom' });
  const sandbox = {
    sandboxId: 'sbx-e2b',
    commands: {
      run: async (cmd, opts) => {
        calls.push({ cmd, opts });
        if (cmd === 'fail') throw exitError;
        if (cmd === 'crash') throw new Error('network down');
        if (cmd.startsWith('base64 -w0')) return { exitCode: 0, stdout: Buffer.from('é\0bytes').toString('base64') + '\n', stderr: '' };
        return { exitCode: 0, stdout: 'ok' };
      },
    },
  };
  const t = new E2BTransport(sandbox);
  assert.equal(t.provider, 'e2b');
  assert.equal(t.sandboxId, 'sbx-e2b');
  assert.deepEqual({ ...(await t.runHost('echo', { timeout: 7 })) }, { exit_code: 0, stdout: 'ok', stderr: '' });
  assert.deepEqual(calls[0].opts, { user: 'root', timeoutMs: 7000 });
  assert.deepEqual({ ...(await t.runHost('fail', { asRoot: false })) }, { exit_code: 2, stdout: 'o', stderr: 'boom' });
  assert.equal(calls[1].opts.user, 'user');
  await assert.rejects(t.runHost('crash'), /network down/);
  assert.deepEqual(await t.readBytes("/var/lib/raytace/it's.db"), Buffer.from('é\0bytes'));
  assert.equal(calls.at(-1).cmd, `base64 -w0 '/var/lib/raytace/it'"'"'s.db'`);
  await t.writeBytes('/var/lib/raytace/containers/x y.json', Buffer.from('{"a": 1}'));
  assert.equal(calls.at(-1).cmd, `mkdir -p /var/lib/raytace/containers && printf '%s' 'eyJhIjogMX0=' | base64 -d > '/var/lib/raytace/containers/x y.json'`);
});

test('wrapE2B() labels the sandbox L2 and starts it unless told not to', async () => {
  const sandbox = { sandboxId: 'sbx', commands: { run: async (cmd) => ({ exitCode: 0, stdout: cmd.includes('ISOLATION_OK') ? 'ISOLATION_OK' : '' }) } };
  const started = await wrapE2B(sandbox, { assuranceLevel: 'L9' });
  assert.equal(started.assuranceLevel, 'L2');
  assert.equal(started.bootstrapped, true);
  const idle = await wrapE2B(sandbox, { autoStart: false });
  assert.equal(idle.bootstrapped, false);
});

test('importing the package does not load the e2b SDK', () => {
  const src = ['index', 'e2b', 'microvm', 'evidence', 'runtime-db', 'transport', 'pyjson']
    .map((name) => readFileSync(new URL(`../src/${name}.mjs`, import.meta.url), 'utf8')).join('\n');
  assert.doesNotMatch(src, /from ['"]e2b['"]|import\(['"]e2b['"]\)/);
});
