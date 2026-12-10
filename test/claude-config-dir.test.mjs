import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'bin', 'raytrace.mjs');
const freePort = () => new Promise((resolve) => {
  const server = createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
});

// Claude Code can keep its settings and transcripts outside ~/.claude
// (CLAUDE_CONFIG_DIR). Setup installs the hook there; the proxy must still
// accept that folder's transcripts when it is started from a shell without
// the variable (another terminal, after a reboot, an editor's MCP server).
test('a proxy started without CLAUDE_CONFIG_DIR accepts transcripts from the folder setup hooked', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-claude-dir-'));
  const home = join(dir, 'raytrace');
  const claudeDir = join(dir, 'claude-work');
  mkdirSync(join(claudeDir, 'projects', '-demo'), { recursive: true });
  mkdirSync(home);
  const port = await freePort();
  writeFileSync(join(home, 'config.env'), `RAYTACE_PORT=${port}\n`);
  const base = { ...process.env, HOME: dir, USERPROFILE: dir, RAYTRACE_HOME: home, RAYTRACE_NO_UPDATE_CHECK: '1' };
  delete base.CLAUDE_CONFIG_DIR;

  const setup = spawnSync(process.execPath, [cli, 'setup', '--yes', '--no-start'], { env: { ...base, CLAUDE_CONFIG_DIR: claudeDir }, encoding: 'utf8' });
  assert.equal(setup.status, 0, setup.stderr);
  assert.match(readFileSync(join(claudeDir, 'settings.json'), 'utf8'), /raytrace hook claude-code/);

  // The proxy as `raytrace start` runs it, from an environment without the variable.
  const envRun = spawnSync(process.execPath, ['--input-type=module', '-e',
    "const { proxyEnv } = await import(process.argv[1]); process.stdout.write(JSON.stringify(proxyEnv()));",
    pathToFileURL(join(root, 'src', 'config.mjs')).href], { env: base, encoding: 'utf8' });
  assert.equal(envRun.status, 0, envRun.stderr);
  const env = JSON.parse(envRun.stdout);
  const proxy = spawn(process.execPath, [join(root, 'proxy', 'raytace-proxy.mjs')], {
    cwd: home, env: { ...env, RAYTRACE_BRIDGE_PORT: String(await freePort()), RAYTACE_GVISOR_FORWARDER: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => {
    proxy.kill('SIGKILL');
    await Promise.race([new Promise((resolve) => proxy.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 5000))]);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await new Promise((resolve, reject) => {
    proxy.stdout.on('data', (chunk) => { if (String(chunk).includes('listening')) resolve(); });
    proxy.once('exit', (code) => reject(new Error(`proxy exited ${code}`)));
  });

  const transcript = join(claudeDir, 'projects', '-demo', '0b5c1a8e-1111-4222-8333-944455556666.jsonl');
  writeFileSync(transcript, '');
  const response = await fetch(`http://127.0.0.1:${port}/raytace/ingest/claude-code`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-raytace-hook': '1', authorization: `Bearer ${readFileSync(join(home, 'api-token'), 'utf8').trim()}` },
    body: JSON.stringify({ session_id: '0b5c1a8e-1111-4222-8333-944455556666', transcript_path: transcript, hook_event_name: 'Stop' }),
  });
  assert.equal(response.status, 202, await response.text());
  assert.ok(existsSync(transcript));
});

test('status and uninstall without CLAUDE_CONFIG_DIR find the hook in the folder setup saved', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-claude-dir-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'raytrace');
  const claudeDir = join(dir, 'claude-work');
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(home);
  writeFileSync(join(home, 'config.env'), 'RAYTACE_PORT=1\n');
  // A home of its own: uninstall also cleans ~/.claude, never the real one.
  const base = { ...process.env, HOME: dir, USERPROFILE: dir, RAYTRACE_HOME: home, RAYTRACE_NO_UPDATE_CHECK: '1' };
  delete base.CLAUDE_CONFIG_DIR;
  const run = (args, env = base) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });

  assert.equal(run(['setup', '--yes', '--no-start'], { ...base, CLAUDE_CONFIG_DIR: claudeDir }).status, 0);
  assert.match(run(['status']).stdout, /claude code\s+recording/);
  const uninstall = run(['uninstall', '--yes']);
  assert.equal(uninstall.status, 0, uninstall.stderr);
  assert.match(uninstall.stdout, /Removed the Claude Code hook/);
  assert.doesNotMatch(readFileSync(join(claudeDir, 'settings.json'), 'utf8'), /raytrace hook claude-code/);
});

// One order everywhere: CLAUDE_CONFIG_DIR, else the folder setup saved, else
// ~/.claude. A later setup from a shell without the variable (to add a key, or
// from another terminal) must not move the hook to ~/.claude and forget the
// folder: the proxy would then refuse that folder's transcripts again.
test('setup again without CLAUDE_CONFIG_DIR keeps the hook and the saved folder', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-claude-dir-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'raytrace');
  const claudeDir = join(dir, 'claude-work');
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(join(dir, '.claude'));
  mkdirSync(home);
  writeFileSync(join(home, 'config.env'), 'RAYTACE_PORT=1\n');
  const base = { ...process.env, HOME: dir, USERPROFILE: dir, RAYTRACE_HOME: home, RAYTRACE_NO_UPDATE_CHECK: '1' };
  delete base.CLAUDE_CONFIG_DIR;
  const run = (args, env = base) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });

  assert.equal(run(['setup', '--yes', '--no-start'], { ...base, CLAUDE_CONFIG_DIR: claudeDir }).status, 0);
  const again = run(['setup', '--yes', '--no-start']);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, new RegExp(`hook kept in ${join(claudeDir, 'settings.json').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.ok(!existsSync(join(dir, '.claude', 'settings.json')), 'the hook was not moved to ~/.claude');
  assert.match(readFileSync(join(home, 'config.env'), 'utf8'), new RegExp(`CLAUDE_CONFIG_DIR=${claudeDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
});

test('uninstall removes the hook from the saved folder and from ~/.claude', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-claude-dir-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'raytrace');
  const claudeDir = join(dir, 'claude-work');
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(join(dir, '.claude'));
  mkdirSync(home);
  writeFileSync(join(home, 'config.env'), 'RAYTACE_PORT=1\n');
  const base = { ...process.env, HOME: dir, USERPROFILE: dir, RAYTRACE_HOME: home, RAYTRACE_NO_UPDATE_CHECK: '1' };
  delete base.CLAUDE_CONFIG_DIR;
  const run = (args, env = base) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });

  // Set up once in ~/.claude, then moved to another folder: both have the hook.
  assert.equal(run(['setup', '--yes', '--no-start']).status, 0);
  assert.equal(run(['setup', '--yes', '--no-start'], { ...base, CLAUDE_CONFIG_DIR: claudeDir }).status, 0);
  for (const folder of [join(dir, '.claude'), claudeDir]) {
    assert.match(readFileSync(join(folder, 'settings.json'), 'utf8'), /raytrace hook claude-code/);
  }
  const uninstall = run(['uninstall', '--yes']);
  assert.equal(uninstall.status, 0, uninstall.stderr);
  for (const folder of [join(dir, '.claude'), claudeDir]) {
    assert.doesNotMatch(readFileSync(join(folder, 'settings.json'), 'utf8'), /raytrace hook claude-code/, folder);
  }
});
