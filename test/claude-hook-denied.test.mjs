// File policy enforcement in the sandbox hook (#177): a path the project
// denied is refused for every file tool, reads included, and a Bash command
// that names it is not run. An `allow` above the `deny` is an exception.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseFilePolicy } from '../src/file-policy.mjs';
import { guardrailsForPlan, planFilePolicyEnforcement } from '../src/file-policy-enforce.mjs';

const source = join(dirname(fileURLToPath(import.meta.url)), '..', 'worker', 'sandbox', 'claude-hook.mjs');
const dir = mkdtempSync(join(tmpdir(), 'raytrace-hook-denied-'));
const hookPath = join(dir, 'claude-hook.mjs');
copyFileSync(source, hookPath);
writeFileSync(join(dir, 'guardrails.json'), JSON.stringify({
  restricted: [],
  watched: [],
  blocked: [],
  denied: ['secrets', '/home/node/.ssh'],
  deniedOperations: [{ path: 'config/prod.json', operations: ['read'] }],
  allowed: ['secrets/public', 'secrets/public.txt', '/home/node/.ssh/known_hosts'],
  denyOutsideWorkspace: false,
}));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const AMBIENT = ['CI', 'GITHUB_ACTIONS', 'HEADLESS', 'RAYTRACE_HEADLESS', 'RAYTRACE_ALLOW_ALL'];
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !AMBIENT.includes(name))), HOME: '/home/node' };

function before(payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookPath], { env });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`hook exited ${code}`));
      try { resolve(out.trim() ? JSON.parse(out).hookSpecificOutput : null); } catch { reject(new Error(`Unexpected hook output: ${out}`)); }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

const fileTool = (tool, path, extra = {}) => before({
  hook_event_name: 'PreToolUse', tool_name: tool, tool_use_id: 'call_policy_1',
  tool_input: { file_path: path }, permission_mode: 'bypassPermissions', ...extra,
});

test('refuses a read of a project file the policy denies', async () => {
  const answer = await fileTool('Read', 'secrets/prod.env');
  assert.equal(answer.permissionDecision, 'deny');
  assert.match(answer.permissionDecisionReason, /denied by this project's file policy/);
});

test('refuses a write to a denied path, and a read of the sandbox home deny', async () => {
  assert.equal((await fileTool('Write', 'secrets/prod.env')).permissionDecision, 'deny');
  assert.equal((await fileTool('Read', '/home/node/.ssh/id_rsa')).permissionDecision, 'deny');
});

test('an allow above the deny is an exception for the hook too', async () => {
  assert.equal(await fileTool('Read', '/home/node/.ssh/known_hosts'), null);
  assert.equal(await fileTool('Write', '/home/node/.ssh/known_hosts'), null);
});

test('expands ~ and $HOME for a file tool', async () => {
  assert.equal((await fileTool('Read', '~/.ssh/id_rsa')).permissionDecision, 'deny');
  assert.equal((await fileTool('Read', '$HOME/.ssh/id_rsa')).permissionDecision, 'deny');
  assert.equal(await fileTool('Read', '~/.ssh/known_hosts'), null);
});

test('an operation-scoped deny refuses only that operation', async () => {
  assert.equal((await fileTool('Read', 'config/prod.json')).permissionDecision, 'deny');
  assert.equal(await fileTool('Write', 'config/prod.json'), null);
});

test('an unrelated file is untouched', async () => {
  assert.equal(await fileTool('Write', 'src/app.js'), null);
});

test('refuses a Bash command that names a denied path', async () => {
  const answer = await before({
    hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'call_policy_2',
    tool_input: { command: 'cat secrets/prod.env' }, permission_mode: 'bypassPermissions',
  });
  assert.equal(answer.permissionDecision, 'deny');
  assert.match(answer.permissionDecisionReason, /denied by this project's file policy/);
});

test('refuses the absolute spelling of a denied path in Bash', async () => {
  const answer = await before({
    hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'call_policy_3',
    tool_input: { command: 'cat /workspace/secrets/prod.env' }, permission_mode: 'bypassPermissions',
  });
  assert.equal(answer.permissionDecision, 'deny');
});

test('expands ~ and $HOME in a Bash command', async () => {
  for (const command of ['cat ~/.ssh/id_rsa', 'cat $HOME/.ssh/id_rsa', 'cat ${HOME}/.ssh/id_rsa']) {
    const answer = await before({
      hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'call_policy_home',
      tool_input: { command }, permission_mode: 'bypassPermissions',
    });
    assert.equal(answer.permissionDecision, 'deny', command);
  }
});

test('an allow above a deny is an exception for a Bash command too', async () => {
  for (const command of ['cat secrets/public.txt', 'cat secrets/public/key.txt', 'cat ~/.ssh/known_hosts', 'cat $HOME/.ssh/known_hosts']) {
    const answer = await before({
      hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'call_policy_allow',
      tool_input: { command }, permission_mode: 'bypassPermissions',
    });
    assert.notEqual(answer?.permissionDecision, 'deny', command);
  }
  // The exception does not cover its siblings.
  const sibling = await before({
    hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'call_policy_allow_sibling',
    tool_input: { command: 'cat secrets/public.txt secrets/prod.env' }, permission_mode: 'bypassPermissions',
  });
  assert.equal(sibling.permissionDecision, 'deny');
});

test('does not refuse a command that merely contains the word', async () => {
  const answer = await before({
    hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'call_policy_4',
    tool_input: { command: 'npm test' }, permission_mode: 'bypassPermissions',
  });
  assert.notEqual(answer.permissionDecision, 'deny');
});

const toolCall = (tool, tool_input, extra = {}) => before({
  hook_event_name: 'PreToolUse', tool_name: tool, tool_use_id: 'call_policy_search',
  tool_input, cwd: '/workspace', permission_mode: 'bypassPermissions', ...extra,
});

test('refuses Grep, Glob, LS, and NotebookRead targeting denied paths', async () => {
  for (const [tool, tool_input] of [
    ['Grep', { pattern: '.', path: '/home/node/.ssh/id_rsa' }],
    ['Grep', { pattern: '.', path: '~/.ssh/id_rsa' }],
    ['Grep', { pattern: '.', path: '$HOME/.ssh' }],
    ['Grep', { pattern: '.', path: 'secrets/prod.env' }],
    ['Grep', { pattern: '.', path: 'secrets' }],
    ['Grep', { pattern: '.', path: 'config/prod.json' }],
    ['Grep', { pattern: '.', glob: 'secrets/**' }],
    ['Grep', { pattern: '.', glob: 'config/prod.json' }],
    ['Grep', { pattern: '.', glob: '{secrets,src}/**' }],
    ['Grep', { pattern: '.', path: 'src', glob: '../secrets/*' }],
    ['Glob', { pattern: '*', path: '/home/node/.ssh' }],
    ['Glob', { pattern: '*', path: 'secrets' }],
    ['Glob', { pattern: 'secrets/**' }],
    ['Glob', { pattern: '~/.ssh/*' }],
    ['Glob', { pattern: '/home/node/.ss*/*' }],
    ['Glob', { pattern: '{secrets,src}/**' }],
    ['Glob', { pattern: 'config/prod.json' }],
    ['LS', { path: '/home/node/.ssh' }],
    ['LS', { path: '~/.ssh' }],
    ['LS', { path: 'secrets' }],
    ['NotebookRead', { notebook_path: 'secrets/nb.ipynb' }],
    ['NotebookRead', { notebook_path: 'config/prod.json' }],
  ]) {
    const answer = await toolCall(tool, tool_input);
    assert.equal(answer?.permissionDecision, 'deny', `${tool} ${JSON.stringify(tool_input)}`);
    assert.match(answer.permissionDecisionReason, /denied by this project's file policy/);
  }
});

test('refuses recursive Grep/Glob over outside-workspace ancestors of denied paths and denied cwd', async () => {
  for (const [tool, tool_input, extra] of [
    ['Grep', { pattern: '.', path: '/home/node' }, {}],
    ['Grep', { pattern: '.', path: '~' }, {}],
    ['Grep', { pattern: '.', path: '/' }, {}],
    ['Grep', { pattern: '.', path: '/home/node', glob: '!*.md' }, {}],
    ['Glob', { pattern: '**/*', path: '/home/node' }, {}],
    ['Grep', { pattern: '.' }, { cwd: '/workspace/secrets' }],
    ['Grep', { pattern: '.' }, { cwd: '/home/node/.ssh' }],
    ['Grep', { pattern: '.' }, { cwd: '/home/node' }],
    ['Glob', { pattern: '*' }, { cwd: '/workspace/secrets' }],
    ['LS', {}, { cwd: '/home/node/.ssh' }],
  ]) {
    const answer = await toolCall(tool, tool_input, extra);
    assert.equal(answer?.permissionDecision, 'deny', `${tool} ${JSON.stringify(tool_input)} ${JSON.stringify(extra)}`);
  }
});

test('allows Grep, Glob, and LS on normal workspace paths and policy allow exceptions', async () => {
  for (const [tool, tool_input] of [
    ['Grep', { pattern: 'TODO' }],
    ['Grep', { pattern: 'TODO', path: 'src' }],
    ['Grep', { pattern: 'TODO', glob: '*.js' }],
    ['Grep', { pattern: 'TODO', glob: '!secrets/**' }],
    ['Grep', { pattern: 'github', path: '~/.ssh/known_hosts' }],
    ['Grep', { pattern: 'ok', path: 'secrets/public' }],
    ['Grep', { pattern: 'ok', glob: 'secrets/public/*' }],
    ['Grep', { pattern: 'ok', path: '/home/node', glob: 'notes/*.txt' }],
    ['Glob', { pattern: '**/*.js' }],
    ['Glob', { pattern: 'src/**/*.js' }],
    ['Glob', { pattern: '*', path: 'secrets/public' }],
    ['LS', { path: '/workspace' }],
    ['LS', { path: 'secrets/public' }],
    ['LS', { path: '/home/node' }],
  ]) {
    assert.equal(await toolCall(tool, tool_input), null, `${tool} ${JSON.stringify(tool_input)}`);
  }
});

test('denyOutsideWorkspace refuses file and search tools outside the project', async () => {
  writeFileSync(join(dir, 'guardrails.json'), JSON.stringify({
    restricted: [], watched: [], blocked: [], denied: [], deniedOperations: [], allowed: [],
    denyOutsideWorkspace: true,
  }));
  const answer = await fileTool('Read', '/etc/passwd');
  assert.equal(answer.permissionDecision, 'deny');
  assert.equal((await toolCall('Grep', { pattern: '.', path: '/etc' }))?.permissionDecision, 'deny');
  assert.equal((await toolCall('Glob', { pattern: '*', path: '/etc' }))?.permissionDecision, 'deny');
  assert.equal((await toolCall('LS', { path: '/etc' }))?.permissionDecision, 'deny');
  assert.equal((await toolCall('Grep', { pattern: '.' }, { cwd: '/tmp' }))?.permissionDecision, 'deny');
  assert.equal(await toolCall('Grep', { pattern: 'TODO' }), null);
});

test('read-only allow inside denied directory allows Read but refuses Write, Edit, Delete, and Bash', async () => {
  const policy = parseFilePolicy(`
rules:
  - pattern: "secrets/public/private.txt"
    action: deny
  - pattern: "secrets/public.txt"
    action: allow
    operations: [read]
  - pattern: "secrets/public/**"
    action: allow
    operations: [read]
  - pattern: "~/.ssh/known_hosts"
    action: allow
    operations: [read]
  - pattern: "secrets/**"
    action: deny
`);
  const guardrails = guardrailsForPlan(planFilePolicyEnforcement({
    policy, workspaceRoot: '/workspace', homeDir: '/home/node', files: [],
  }));
  writeFileSync(join(dir, 'guardrails.json'), JSON.stringify({
    restricted: [], watched: [], blocked: [], ...guardrails,
  }));

  // Read succeeds on the read-only exceptions.
  assert.equal(await fileTool('Read', 'secrets/public.txt'), null);
  assert.equal(await fileTool('Read', 'secrets/public/readme.md'), null);
  assert.equal(await fileTool('Read', '~/.ssh/known_hosts'), null);

  // Mutating file tools and Bash commands on the read-only exceptions are refused.
  for (const [tool, path] of [
    ['Write', 'secrets/public.txt'],
    ['Edit', 'secrets/public.txt'],
    ['Delete', 'secrets/public.txt'],
    ['Write', 'secrets/public/readme.md'],
    ['Write', '~/.ssh/known_hosts'],
    ['Read', 'secrets/prod.env'],
    ['Read', 'secrets/public/private.txt'],
    ['Read', '~/.ssh/id_rsa'],
  ]) {
    const answer = await fileTool(tool, path);
    assert.equal(answer?.permissionDecision, 'deny', `${tool} ${path}`);
  }
  for (const command of [
    'echo pwn > secrets/public.txt',
    'rm secrets/public.txt',
    'echo evil >> ~/.ssh/known_hosts',
  ]) {
    const answer = await before({
      hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'call_ro_bash',
      tool_input: { command }, permission_mode: 'bypassPermissions',
    });
    assert.equal(answer?.permissionDecision, 'deny', command);
  }
});
