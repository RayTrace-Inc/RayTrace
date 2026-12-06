// File tools: the hook refuses a change to a file the owner restricted, never
// a read (Read joined the PreToolUse matcher only so the hook can announce the
// call to the recorder; the file lock on the host decides reads).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = join(dirname(fileURLToPath(import.meta.url)), '..', 'worker', 'sandbox', 'claude-hook.mjs');
const dir = mkdtempSync(join(tmpdir(), 'raytrace-hook-files-'));
const hookPath = join(dir, 'claude-hook.mjs');
copyFileSync(source, hookPath);
writeFileSync(join(dir, 'guardrails.json'), JSON.stringify({ restricted: ['config/keys.js'], watched: [], blocked: [] }));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const AMBIENT = ['CI', 'GITHUB_ACTIONS', 'HEADLESS', 'RAYTRACE_HEADLESS', 'RAYTRACE_ALLOW_ALL'];
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !AMBIENT.includes(name)));

/** The hook's answer before a file tool: its decision, or null when it says nothing (the tool goes ahead). */
function before(tool, file) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookPath], { env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`hook exited ${code}`));
      try { resolve(out.trim() ? JSON.parse(out).hookSpecificOutput : null); } catch { reject(new Error(`Unexpected hook output: ${out}`)); }
    });
    child.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_use_id: 'toolu_files_1',
      tool_input: { file_path: file }, cwd: '/workspace', permission_mode: 'bypassPermissions' }));
  });
}

for (const tool of ['Write', 'Edit', 'MultiEdit']) {
  test(`refuses ${tool} of a restricted file`, async () => {
    const answer = await before(tool, '/workspace/config/keys.js');
    assert.equal(answer?.permissionDecision, 'deny');
    assert.match(answer.permissionDecisionReason, /config\/keys\.js is restricted by this project's owner/);
  });
}

test('never refuses Read, even of a restricted file', async () => {
  assert.equal(await before('Read', '/workspace/config/keys.js'), null);
});

test('says nothing before a tool on a file that is not restricted', async () => {
  assert.equal(await before('Write', '/workspace/src/app.js'), null);
  assert.equal(await before('Read', '/workspace/src/app.js'), null);
});

test('file_policy enforces deny rules for new files, reads, operations, symlinks, and outside-workspace paths', async (t) => {
  const policyDir = mkdtempSync(join(tmpdir(), 'raytrace-hook-policy-'));
  const wsDir = join(policyDir, 'ws');
  const homeDir = join(policyDir, 'home');
  mkdirSync(join(wsDir, 'secrets'), { recursive: true });
  mkdirSync(join(wsDir, 'migrations'), { recursive: true });
  mkdirSync(join(homeDir, '.ssh'), { recursive: true });
  writeFileSync(join(wsDir, 'secrets', 'prod.txt'), 'secret');
  writeFileSync(join(wsDir, 'secrets', 'public.txt'), 'ok');
  writeFileSync(join(wsDir, 'migrations', '001.sql'), 'SELECT 1;');
  writeFileSync(join(homeDir, '.ssh', 'id_rsa'), 'KEY');
  symlinkSync(join(wsDir, 'secrets', 'prod.txt'), join(wsDir, 'innocent-link.txt'));
  const policyHook = join(policyDir, 'claude-hook.mjs');
  copyFileSync(source, policyHook);
  writeFileSync(join(policyDir, 'guardrails.json'), JSON.stringify({
    restricted: ['manual-lock.txt'],
    watched: [],
    blocked: [],
    file_policy: {
      version: 1,
      default_action: 'allow',
      outside_workspace: 'deny',
      use_defaults: true,
      rules: [
        { pattern: 'secrets/public.txt', action: 'allow' },
        { pattern: 'secrets/**', action: 'deny', reason: 'no secret access' },
        { pattern: 'migrations/**', action: 'deny', operations: ['write', 'delete'], reason: 'immutable migrations' },
      ],
    },
  }));
  t.after(() => rmSync(policyDir, { recursive: true, force: true }));

  const ask = (tool, file) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [policyHook], {
      env: { ...env, RAYTRACE_WORKSPACE: wsDir, HOME: homeDir },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`hook exited ${code}`));
      try { resolve(out.trim() ? JSON.parse(out).hookSpecificOutput : null); } catch { reject(new Error(`Unexpected hook output: ${out}`)); }
    });
    child.stdin.end(JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: tool,
      tool_use_id: 'toolu_policy_1',
      tool_input: { file_path: file },
      cwd: wsDir,
      permission_mode: 'bypassPermissions',
    }));
  });

  // New file not yet on disk under secrets/** is refused.
  const newSecret = await ask('Write', join(wsDir, 'secrets', 'new-api.key'));
  assert.equal(newSecret?.permissionDecision, 'deny');
  assert.match(newSecret.permissionDecisionReason, /secrets\/\*\*.*no secret access/);

  // Read on unscoped deny rule is refused.
  const readSecret = await ask('Read', join(wsDir, 'secrets', 'prod.txt'));
  assert.equal(readSecret?.permissionDecision, 'deny');
  assert.match(readSecret.permissionDecisionReason, /denied for read/);

  // Narrow allow above broad deny lets both Read and Write proceed.
  assert.equal(await ask('Read', join(wsDir, 'secrets', 'public.txt')), null);
  assert.equal(await ask('Write', join(wsDir, 'secrets', 'public.txt')), null);

  // Operation-scoped deny allows Read but refuses Write/Edit.
  assert.equal(await ask('Read', join(wsDir, 'migrations', '001.sql')), null);
  const editMig = await ask('Edit', join(wsDir, 'migrations', '001.sql'));
  assert.equal(editMig?.permissionDecision, 'deny');
  assert.match(editMig.permissionDecisionReason, /migrations\/\*\*/);

  // Symlink inside workspace pointing to a denied secret is still refused.
  const symRead = await ask('Read', join(wsDir, 'innocent-link.txt'));
  assert.equal(symRead?.permissionDecision, 'deny');
  assert.match(symRead.permissionDecisionReason, /secrets\/\*\*/);

  // Built-in default ~/.ssh/** and outside_workspace: deny are enforced.
  const sshRead = await ask('Read', join(homeDir, '.ssh', 'id_rsa'));
  assert.equal(sshRead?.permissionDecision, 'deny');
  assert.match(sshRead.permissionDecisionReason, /~\/\.ssh\/\*\*/);

  const outsideWrite = await ask('Write', '/etc/hosts');
  assert.equal(outsideWrite?.permissionDecision, 'deny');
  assert.match(outsideWrite.permissionDecisionReason, /outside_workspace/);

  // Manual restricted list still enforces writes even when file_policy allows the path.
  const manualWrite = await ask('Write', join(wsDir, 'manual-lock.txt'));
  assert.equal(manualWrite?.permissionDecision, 'deny');
  assert.match(manualWrite.permissionDecisionReason, /restricted by this project's owner/);
});
