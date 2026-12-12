// The enforcement plan (#177): what a sandbox refuses and what a pack drops.
// Every entry must agree with the matcher, so rule order is the matcher's and
// a later rule can never turn an earlier `deny` back on or off.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { evaluateFileAccess, parseFilePolicy } from '../src/file-policy.mjs';
import {
  applyPolicyToFiles,
  filePolicyForProject,
  guardrailsForPlan,
  literalPatternBase,
  planFilePolicyEnforcement,
} from '../src/file-policy-enforce.mjs';

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'raytrace-enforce-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const write = (root, file, text = 'x') => {
  mkdirSync(join(root, file, '..'), { recursive: true });
  writeFileSync(join(root, file), text);
};

const plan = (root, text, files, options = {}) => planFilePolicyEnforcement({
  policy: parseFilePolicy(text), workspaceRoot: root, homeDir: '/home/node', files, ...options,
});

const entryFor = (result, path) => [...result.denied, ...result.deniedOperations].find((entry) => entry.path === path);

// The built-in home denies are always part of a plan; these tests are about
// the project's own rules, so they look at workspace entries only.
const workspaceDenied = (result) => result.denied.filter((entry) => entry.scope === 'workspace');

test('a trailing slash gets the same sandbox enforcement plan as a recursive directory glob', (t) => {
  const root = project(t);
  const files = ['secrets/key.txt', 'secrets/nested/other.txt', 'src/app.js'];
  for (const file of files) write(root, file);
  const text = (pattern) => `rules:\n  - pattern: "${pattern}"\n    action: deny\n`;
  const actual = plan(root, text('secrets/'), files);
  const expected = plan(root, text('secrets/**'), files);
  assert.deepEqual(actual, expected);
  assert.equal(entryFor(actual, 'secrets')?.scope, 'workspace');
  assert.deepEqual(actual.lockFiles, files.slice(0, 2));
  assert.deepEqual(guardrailsForPlan(actual), guardrailsForPlan(expected));
});

test('a literal deny becomes a directory entry, and its files are excluded', (t) => {
  const root = project(t);
  write(root, 'secrets/prod.env');
  write(root, 'src/app.js');
  const result = plan(root, `
rules:
  - pattern: "secrets/**"
    action: deny
`, ['secrets/prod.env', 'src/app.js']);
  const entry = entryFor(result, 'secrets');
  assert.equal(entry?.scope, 'workspace');
  assert.deepEqual(result.excludedFiles, ['secrets/prod.env']);
  assert.ok(!result.excludedFiles.includes('src/app.js'));
  assert.deepEqual(result.lockFiles, ['secrets/prod.env']);
});

test('a glob deny is enforced file by file', (t) => {
  const root = project(t);
  for (const file of ['certs/a.pem', 'certs/a.txt']) write(root, file);
  const result = plan(root, `
rules:
  - pattern: "**/*.pem"
    action: deny
`, ['certs/a.pem', 'certs/a.txt']);
  assert.deepEqual(workspaceDenied(result).map((entry) => entry.path), ['certs/a.pem']);
  assert.deepEqual(result.excludedFiles, ['certs/a.pem']);
  // The host lock is expanded to the file, not left as a glob.
  assert.deepEqual(result.lockFiles, ['certs/a.pem']);
  assert.deepEqual(guardrailsForPlan(result).lockFiles, ['certs/a.pem']);
});

test('an allow above a deny wins in the matcher and in the plan', (t) => {
  const root = project(t);
  write(root, 'secrets/public/readme.md');
  write(root, 'secrets/prod.env');
  const text = `
rules:
  - pattern: "secrets/public/**"
    action: allow
  - pattern: "secrets/**"
    action: deny
`;
  const result = plan(root, text, ['secrets/public/readme.md', 'secrets/prod.env']);
  const policy = parseFilePolicy(text);
  assert.equal(evaluateFileAccess(policy, join(root, 'secrets/public/readme.md'), { workspaceRoot: root, operation: 'read' }).action, 'allow');
  // The exception is carried for the hook, so the directory deny does not
  // refuse the file the matcher allows, and the pack keeps it.
  assert.ok(entryFor(result, 'secrets').exceptions.some((entry) => entry.workspaceRelative === 'secrets/public'));
  assert.deepEqual(result.excludedFiles, ['secrets/prod.env']);
  assert.deepEqual(result.lockFiles, ['secrets/prod.env']);
  assert.deepEqual(guardrailsForPlan(result).allowed, ['secrets/public']);
});

test('a deny above an allow cannot be undone by the later allow', (t) => {
  const root = project(t);
  write(root, 'secrets/prod.env');
  const text = `
rules:
  - pattern: "secrets/**"
    action: deny
  - pattern: "secrets/prod.env"
    action: allow
`;
  const result = plan(root, text, ['secrets/prod.env']);
  const policy = parseFilePolicy(text);
  assert.equal(evaluateFileAccess(policy, join(root, 'secrets/prod.env'), { workspaceRoot: root, operation: 'read' }).action, 'deny');
  assert.deepEqual(result.excludedFiles, ['secrets/prod.env']);
  assert.deepEqual(guardrailsForPlan(result).allowed, []);
});

test('the built-in home denies become absolute sandbox entries', (t) => {
  const root = project(t);
  const result = plan(root, 'version: 1\n', []);
  const ssh = entryFor(result, '/home/node/.ssh');
  const aws = entryFor(result, '/home/node/.aws');
  assert.equal(ssh?.scope, 'absolute');
  assert.equal(aws?.scope, 'absolute');
  assert.ok(!result.excludedFiles.length);
});

test('sandbox roots stay lexical even when the host resolves them elsewhere', (t) => {
  const parent = project(t);
  const root = join(parent, 'workspace');
  const realHome = join(parent, 'real-home');
  const sandboxHome = join(parent, 'sandbox-home');
  mkdirSync(root, { recursive: true });
  mkdirSync(join(realHome, '.ssh'), { recursive: true });
  try {
    symlinkSync(realHome, sandboxHome, 'dir');
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') { t.skip('symlinks are not permitted here'); return; }
    throw error;
  }
  const result = plan(root, `
rules:
  - pattern: "~/.ssh/**"
    action: deny
`, [], { homeDir: sandboxHome });
  const entry = entryFor(result, join(sandboxHome, '.ssh').replaceAll('\\', '/'));
  assert.equal(entry?.scope, 'absolute');
  // The host would resolve the symlink to real-home, but the sandbox path is
  // virtual: it must stay the name the hook and the guardrail validator see.
  assert.ok(!entry.path.includes('real-home'));
});

test('an allow above a home default adds an exception, and a deny above it does not', (t) => {
  const root = project(t);
  const allowed = plan(root, `
rules:
  - pattern: "~/.ssh/known_hosts"
    action: allow
`, []);
  assert.deepEqual(guardrailsForPlan(allowed).allowed, ['/home/node/.ssh/known_hosts']);

  const denied = plan(root, `
rules:
  - pattern: "~/.ssh/**"
    action: deny
  - pattern: "~/.ssh/known_hosts"
    action: allow
`, []);
  assert.deepEqual(guardrailsForPlan(denied).allowed, []);
});

test('an operation-scoped deny is a hook entry, never a lock', (t) => {
  const root = project(t);
  write(root, 'config/prod.json');
  const result = plan(root, `
rules:
  - pattern: "config/prod.json"
    action: deny
    operations: [read]
`, ['config/prod.json']);
  assert.equal(workspaceDenied(result).length, 0);
  const entry = result.deniedOperations.find((item) => item.path === 'config/prod.json');
  assert.deepEqual(entry.operations, ['read']);
  assert.equal(entry.scope, 'workspace');
  assert.deepEqual(result.excludedFiles, []);
});

test('outside_workspace: deny is carried as one flag', (t) => {
  const root = project(t);
  const result = plan(root, 'outside_workspace: deny\n', []);
  assert.equal(result.outsideDenied, true);
  assert.equal(guardrailsForPlan(result).denyOutsideWorkspace, true);
});

test('the pack filter drops denied files and keeps the rest', (t) => {
  const root = project(t);
  write(root, 'secrets/prod.env');
  write(root, 'src/app.js');
  mkdirSync(join(root, '.raytrace'), { recursive: true });
  write(root, '.raytrace/files.yaml', 'rules:\n  - pattern: "secrets/**"\n    action: deny\n');
  const applied = applyPolicyToFiles({ projectRoot: root, files: ['secrets/prod.env', 'src/app.js'] });
  assert.deepEqual(applied.files, ['src/app.js']);
  assert.deepEqual(applied.excluded, ['secrets/prod.env']);
  assert.equal(applied.guardrails.denied.includes('secrets'), true);
});

test('a packed project keeps the full list for enforcement', async (t) => {
  const root = project(t);
  write(root, '.env');
  write(root, 'src/app.js');
  mkdirSync(join(root, '.raytrace'), { recursive: true });
  write(root, '.raytrace/files.yaml', 'rules:\n  - pattern: "**/.env*"\n    action: deny\n');
  const { policyProject } = await import('../src/sandbox.mjs');
  const listing = policyProject(root, { files: ['.env', 'src/app.js'], skipped: [], total: 10 });
  // The pack leaves the denied file out, but local enforcement still receives
  // it, so the hook and the host lock cover the glob.
  assert.deepEqual(listing.files, ['src/app.js']);
  assert.deepEqual(listing.allFiles, ['.env', 'src/app.js']);
  assert.deepEqual(listing.excludedByPolicy, ['.env']);
  const planned = guardrailsForPlan(plan(root, 'rules:\n  - pattern: "**/.env*"\n    action: deny\n',
    listing.allFiles));
  // The two built-in home denies are always present; the project file is here.
  assert.deepEqual(planned.denied.filter((path) => !path.startsWith('/')), ['.env']);
  assert.deepEqual(planned.lockFiles, ['.env']);
});

test('a symlink inside the project cannot smuggle a denied file into the pack', (t) => {
  const root = project(t);
  write(root, 'outside/secret.txt');
  mkdirSync(join(root, 'src'), { recursive: true });
  try {
    symlinkSync(join(root, 'outside/secret.txt'), join(root, 'src/link.txt'));
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') { t.skip('symlinks are not permitted here'); return; }
    throw error;
  }
  mkdirSync(join(root, '.raytrace'), { recursive: true });
  write(root, '.raytrace/files.yaml', 'rules:\n  - pattern: "outside/**"\n    action: deny\n');
  const applied = applyPolicyToFiles({ projectRoot: root, files: ['src/link.txt', 'outside/secret.txt'] });
  assert.deepEqual(applied.files, []);
  assert.deepEqual(applied.excluded.sort(), ['outside/secret.txt', 'src/link.txt']);
});

test('a rule about a path the sandbox cannot see is not turned into an entry', (t) => {
  const root = project(t);
  const result = plan(root, `
rules:
  - pattern: "/etc/**"
    action: deny
`, []);
  assert.deepEqual(workspaceDenied(result), []);
});

test('literalPatternBase strips a directory glob and refuses a segment glob', () => {
  assert.equal(literalPatternBase('~/.ssh/**'), '~/.ssh');
  assert.equal(literalPatternBase('secrets/*'), 'secrets');
  assert.equal(literalPatternBase('**/.env*'), null);
  assert.equal(literalPatternBase('**/id_rsa'), null);
});

test('a malformed policy stops the pack instead of being ignored', async (t) => {
  const root = project(t);
  mkdirSync(join(root, '.raytrace'), { recursive: true });
  write(root, '.raytrace/files.yaml', 'rules: [\n');
  const { policyProject } = await import('../src/sandbox.mjs');
  assert.throws(() => policyProject(root, { files: [], skipped: [], total: 0 }), /files\.yaml/);
});

test('a read-only allow inside a denied directory does not grant write/delete via allowed', (t) => {
  const root = project(t);
  write(root, 'secrets/public.txt');
  write(root, 'secrets/public/readme.md');
  write(root, 'secrets/public/private.txt');
  write(root, 'secrets/prod.env');
  const result = plan(root, `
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
`, ['secrets/public.txt', 'secrets/public/readme.md', 'secrets/public/private.txt', 'secrets/prod.env']);

  const guardrails = guardrailsForPlan(result);
  assert.deepEqual(guardrails.allowed, []);
  const byPath = new Map(guardrails.deniedOperations.map((item) => [item.path, item.operations]));
  assert.deepEqual(byPath.get('secrets/public.txt'), ['access', 'write', 'delete', 'execute']);
  assert.deepEqual(byPath.get('secrets/public'), ['access', 'write', 'delete', 'execute']);
  assert.deepEqual(byPath.get('/home/node/.ssh/known_hosts'), ['access', 'write', 'delete', 'execute']);

  // Read-only exceptions stay packed so reads work, while host locks prevent write/delete.
  assert.deepEqual(result.excludedFiles.sort(), ['secrets/prod.env', 'secrets/public/private.txt']);
  assert.deepEqual(result.lockFiles.sort(), [
    'secrets/prod.env',
    'secrets/public.txt',
    'secrets/public/private.txt',
    'secrets/public/readme.md',
  ]);
});

test('a write-only allow inside a denied directory is not locked read-only and blocks reads', (t) => {
  const root = project(t);
  write(root, 'secrets/dropzone.txt');
  write(root, 'secrets/prod.env');
  const result = plan(root, `
rules:
  - pattern: "secrets/dropzone.txt"
    action: allow
    operations: [write]
  - pattern: "secrets/**"
    action: deny
`, ['secrets/dropzone.txt', 'secrets/prod.env']);

  const guardrails = guardrailsForPlan(result);
  assert.deepEqual(guardrails.allowed, []);
  const entry = guardrails.deniedOperations.find((item) => item.path === 'secrets/dropzone.txt');
  assert.deepEqual(entry?.operations, ['access', 'read', 'delete', 'execute']);
  assert.deepEqual(result.excludedFiles, ['secrets/prod.env']);
  assert.deepEqual(result.lockFiles, ['secrets/prod.env']);
});

test('an operation-scoped allow on the same prefix as a deny never enters guardrails.allowed', (t) => {
  const root = project(t);
  write(root, 'secrets/prod.env');
  const result = plan(root, `
rules:
  - pattern: "secrets/**"
    action: allow
    operations: [read]
  - pattern: "secrets/**"
    action: deny
`, ['secrets/prod.env']);

  const guardrails = guardrailsForPlan(result);
  assert.deepEqual(guardrails.allowed, []);
  const entry = guardrails.deniedOperations.find((item) => item.path === 'secrets');
  assert.deepEqual(entry?.operations, ['access', 'write', 'delete', 'execute']);
  assert.deepEqual(result.lockFiles, ['secrets/prod.env']);
  assert.deepEqual(result.excludedFiles, []);
});

test('glob allow above a directory deny keeps matched files packed, unlocked, and in guardrails.allowed', (t) => {
  const root = project(t);
  write(root, 'secrets/README.md');
  write(root, 'secrets/prod.env');
  const result = plan(root, `
rules:
  - pattern: "secrets/*.md"
    action: allow
  - pattern: "secrets/**"
    action: deny
`, ['secrets/README.md', 'secrets/prod.env']);

  assert.deepEqual(result.excludedFiles, ['secrets/prod.env']);
  assert.deepEqual(result.lockFiles, ['secrets/prod.env']);
  assert.deepEqual(guardrailsForPlan(result).allowed, ['secrets/README.md']);
});

test('higher-precedence glob and literal denies inside a literal allow are excluded, locked, and denied', (t) => {
  const root = project(t);
  write(root, 'secrets/public/readme.md');
  write(root, 'secrets/public/api.key');
  write(root, 'secrets/public/private.txt');
  write(root, 'secrets/prod.env');
  const result = plan(root, `
rules:
  - pattern: "**/*.key"
    action: deny
  - pattern: "secrets/public/private.txt"
    action: deny
  - pattern: "secrets/public/**"
    action: allow
  - pattern: "secrets/**"
    action: deny
`, ['secrets/public/readme.md', 'secrets/public/api.key', 'secrets/public/private.txt', 'secrets/prod.env']);

  assert.deepEqual(result.excludedFiles.sort(), ['secrets/prod.env', 'secrets/public/api.key', 'secrets/public/private.txt']);
  assert.deepEqual(result.lockFiles.sort(), ['secrets/prod.env', 'secrets/public/api.key', 'secrets/public/private.txt']);
  const deniedPaths = workspaceDenied(result).map((entry) => entry.path);
  assert.ok(deniedPaths.includes('secrets/public/api.key'));
  assert.ok(deniedPaths.includes('secrets/public/private.txt'));
});

test('operation-scoped directory deny prefixes do not suppress narrower glob denies', (t) => {
  const root = project(t);
  write(root, 'migrations/001.sql');
  write(root, 'migrations/.env');
  const result = plan(root, `
rules:
  - pattern: "**/.env*"
    action: deny
  - pattern: "migrations/**"
    action: deny
    operations: [write, delete]
`, ['migrations/001.sql', 'migrations/.env']);

  assert.deepEqual(result.excludedFiles, ['migrations/.env']);
  assert.deepEqual(result.lockFiles, ['migrations/.env']);
  assert.deepEqual(workspaceDenied(result).map((entry) => entry.path), ['migrations/.env']);
  assert.deepEqual(result.deniedOperations.map((entry) => entry.path), ['migrations']);
});

