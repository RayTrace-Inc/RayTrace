import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { executeSequence, copyWorkspace, executionChildEnv, terminateProcessTree } from './execution-runner.mjs';
import { providerConfig } from './providers.mjs';
import { skipFakeCodex } from '../test/helpers.mjs';
const exec = promisify(execFile);

async function makeFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'raytace-exec-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  await mkdir(source); await exec('git', ['init', '-q'], { cwd: source });
  await writeFile(join(source, 'transaction.js'), 'original'); await writeFile(join(source, '.env'), 'SECRET=value');
  return { root, source };
}

test('copyWorkspace copies current files and isolates secrets', async (t) => {
  const { root, source } = await makeFixture(t);
  try { await symlink(join(source, '.env'), join(source, 'secret-link')); }
  catch (error) { if (error.code === 'EPERM' || error.code === 'EACCES') { t.skip('symlinks are not permitted here'); return; } throw error; }
  const copy = join(root, 'copy'); await mkdir(copy); await copyWorkspace(source, copy);
  assert.equal(await readFile(join(copy, 'transaction.js'), 'utf8'), 'original');
  await assert.rejects(readFile(join(copy, '.env'))); await assert.rejects(readFile(join(copy, 'secret-link')));
});

test('execution copies current files, isolates secrets, forwards the selected model and enforces the request cap', { timeout: 15000, skip: skipFakeCodex }, async (t) => {
  const { root, source } = await makeFixture(t);
  const bin = join(root, 'bin'); await mkdir(bin);
  const seen = [];
  const upstream = createServer(async (req, res) => { let body = ''; for await (const chunk of req) body += chunk; seen.push(JSON.parse(body)); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"status":"completed","output":[]}'); });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  // A fake Codex client exercises the actual gateway without running paid models.
  await writeFile(join(bin, 'codex'), `#!${process.execPath}\nconst fs=require('node:fs'); const a=process.argv.slice(2); const base=a.find(x=>x.startsWith('model_providers.raytace_execution.base_url=')).split('=')[1].replaceAll('"',''); const cwd=a[a.indexOf('--cd')+1]; if(!a.includes('workspace-write')||!a.includes('never')||!a.includes('--ignore-user-config'))process.exit(3); fs.writeFileSync(cwd+'/transaction.js','edited copy'); let prompt='';process.stdin.on('data',x=>prompt+=x);process.stdin.on('end',async()=>{for(let i=0;i<3;i++){const r=await fetch(base+'/responses',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'wrong',input:prompt})});await r.text();console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'done'}}));} });`, { mode: 0o755 });
  const oldPath = process.env.PATH; process.env.PATH = `${bin}${delimiter}${oldPath}`;
  t.after(() => { process.env.PATH = oldPath; });
  const routing = providerConfig({ RAYTACE_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'test', RAYTACE_OPENROUTER_UPSTREAM: `http://127.0.0.1:${upstream.address().port}` });
  const job = { id: 'test-run', model: routing.defaultModel, max_requests: 2, events: [] };
  await executeSequence(job, { input: [{ role: 'user', content: 'fix transaction' }] }, routing, source, join(root, 'runs'), new AbortController().signal);
  assert.equal(job.status, 'limited'); assert.equal(seen.length, 2); assert.equal(seen[0].model, routing.defaultModel);
  assert.equal(await readFile(join(source, 'transaction.js'), 'utf8'), 'original');
  assert.equal(await readFile(join(job.workspace, 'transaction.js'), 'utf8'), 'edited copy');
});

test('executionChildEnv preserves Windows runtime vars without leaking secrets', () => {
  const source = {
    PATH: 'C:\\Windows\\System32',
    SystemRoot: 'C:\\Windows',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    APPDATA: 'C:\\Users\\test\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local',
    USERPROFILE: 'C:\\Users\\test',
    TEMP: 'C:\\Temp',
    TMP: 'C:\\Temp',
    OPENROUTER_API_KEY: 'sk-should-not-leak',
  };

  const winEnv = executionChildEnv('C:\\home', source, 'win32');
  assert.equal(winEnv.SystemRoot, 'C:\\Windows');
  assert.equal(winEnv.PATHEXT, '.COM;.EXE;.BAT;.CMD');
  assert.equal(winEnv.ComSpec, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(winEnv.APPDATA, 'C:\\Users\\test\\AppData\\Roaming');
  assert.equal(winEnv.LOCALAPPDATA, 'C:\\Users\\test\\AppData\\Local');
  assert.equal(winEnv.USERPROFILE, 'C:\\Users\\test');
  assert.equal(winEnv.TEMP, 'C:\\Temp');
  assert.equal(winEnv.TMP, 'C:\\Temp');
  assert.equal(winEnv.OPENROUTER_API_KEY, undefined);

  const linuxEnv = executionChildEnv('/tmp/home', source, 'linux');
  assert.deepEqual(linuxEnv, {
    PATH: 'C:\\Windows\\System32',
    HOME: '/tmp/home',
    CODEX_HOME: '/tmp/home',
    TMPDIR: '/tmp/home',
  });
});

test('terminateProcessTree uses negative PID on POSIX and taskkill with fallback on win32', () => {
  const killed = [];
  terminateProcessTree({ pid: 1234 }, 'SIGTERM', {
    platform: 'linux',
    kill: (pid, signal) => killed.push([pid, signal]),
  });
  assert.deepEqual(killed, [[-1234, 'SIGTERM']]);

  const taskkillCalls = [];
  let fallbackCalled = false;
  terminateProcessTree({ pid: 5678, kill: () => { fallbackCalled = true; } }, 'SIGTERM', {
    platform: 'win32',
    runTaskkill: (pid, onError) => {
      taskkillCalls.push(pid);
      onError(new Error('taskkill unavailable'));
    },
  });
  assert.deepEqual(taskkillCalls, [5678]);
  assert.equal(fallbackCalled, true);
});

test('terminateProcessTree actually terminates a live child process on this platform', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    detached: process.platform !== 'win32',
    stdio: 'ignore',
  });
  const exited = once(child, 'exit');
  terminateProcessTree(child, 'SIGTERM');
  const timeout = new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('child was not terminated in time')), 5000);
    timer.unref();
  });
  await Promise.race([exited, timeout]);
  assert.notEqual(child.exitCode === null && child.signalCode === null, true);
});
