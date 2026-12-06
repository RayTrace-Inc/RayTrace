import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  deriveSandboxGuardrails,
  FilePolicyError,
  MAX_WATCHED_GUARDRAILS,
  parseFilePolicy,
} from '../src/file-policy.mjs';
import { prepareLocalPolicyGuardrails } from '../src/local-sandbox.mjs';

const CLI = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));

function makeDir(t, prefix = 'raytrace-policy-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(cwd, args, envExtra = {}) {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-policy-home-'));
  try {
    const result = spawnSync(process.execPath, [CLI, ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 10_000,
      env: { ...process.env, RAYTRACE_HOME: home, RAYTRACE_NO_UPDATE_CHECK: '1', ...envExtra },
    });
    assert.ifError(result.error);
    return result;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test('deriveSandboxGuardrails maps deny/warn/allow rules and operation scopes', (t) => {
  const root = makeDir(t);
  const policy = parseFilePolicy(`
version: 1
rules:
  - pattern: secrets/public.txt
    action: allow
  - pattern: secrets/**
    action: deny
    reason: no secrets
  - pattern: migrations/**
    action: deny
    operations: [write, delete]
  - pattern: audit/read-only-secret.txt
    action: deny
    operations: [read]
  - pattern: config/prod/**
    action: warn
`, { policyPath: join(root, '.raytrace', 'files.yaml') });

  const files = [
    'src/index.js',
    'secrets/public.txt',
    'secrets/api.json',
    'migrations/001_init.sql',
    'audit/read-only-secret.txt',
    'config/prod/db.yaml',
  ];
  const result = deriveSandboxGuardrails(policy, files, { workspaceRoot: root });
  assert.deepEqual(result.restricted, ['migrations/001_init.sql', 'secrets/api.json']);
  assert.deepEqual(result.watched, ['audit/read-only-secret.txt', 'config/prod/db.yaml']);
  assert.equal(result.file_policy.version, 1);
  assert.equal(result.file_policy.rules.length, 5);
  assert.deepEqual(result.truncated, { restricted: 0, watched: 0 });
});

test('deriveSandboxGuardrails caps watched files at MAX_WATCHED_GUARDRAILS', (t) => {
  const root = makeDir(t);
  const policy = parseFilePolicy('version: 1\ndefault_action: warn\n', { policyPath: join(root, '.raytrace', 'files.yaml') });
  const files = Array.from({ length: MAX_WATCHED_GUARDRAILS + 25 }, (_, i) => `file-${i}.txt`);
  const result = deriveSandboxGuardrails(policy, files, { workspaceRoot: root });
  assert.equal(result.watched.length, MAX_WATCHED_GUARDRAILS);
  assert.equal(result.truncated.watched, 25);
});

test('prepareLocalPolicyGuardrails returns null without policy file and fails closed on invalid policy', (t) => {
  const root = makeDir(t);
  assert.equal(prepareLocalPolicyGuardrails(root, ['src/a.js'], { env: {} }), null);

  mkdirSync(join(root, '.raytrace'), { recursive: true });
  writeFileSync(join(root, '.raytrace', 'files.yaml'), 'version: 1\nrules:\n  - pattern: secrets/**\n    action: explode\n');
  assert.throws(() => prepareLocalPolicyGuardrails(root, ['secrets/a.txt'], { env: {} }), FilePolicyError);

  writeFileSync(join(root, '.raytrace', 'files.yaml'), 'version: 1\nrules:\n  - pattern: secrets/**\n    action: deny\n');
  const prepared = prepareLocalPolicyGuardrails(root, ['secrets/a.txt', 'src/index.js'], { env: {} });
  assert.ok(prepared);
  assert.deepEqual(prepared.restricted, ['secrets/a.txt']);
  assert.deepEqual(prepared.watched, []);
  assert.equal(prepared.file_policy.rules[0].pattern, 'secrets/**');
});

test('raytrace policy init creates starter policy, refuses overwrite without --force, and validates cleanly', (t) => {
  const root = makeDir(t);
  const first = runCli(root, ['policy', 'init']);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Created \.raytrace\/files\.yaml/);
  const policyFile = join(root, '.raytrace', 'files.yaml');
  assert.ok(existsSync(policyFile));

  // Refuses overwrite without --force
  const second = runCli(root, ['policy', 'init']);
  assert.equal(second.status, 1);
  assert.match(second.stderr, /already exists.*--force/);

  // Overwrites with --force
  writeFileSync(policyFile, 'custom\n');
  const forced = runCli(root, ['policy', 'init', '--force']);
  assert.equal(forced.status, 0, forced.stderr);
  assert.match(readFileSync(policyFile, 'utf8'), /version: 1/);

  // Starter policy validates cleanly (human and --json)
  const valid = runCli(root, ['policy', 'validate']);
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.stdout, /Policy valid: \.raytrace\/files\.yaml/);
  assert.match(valid.stdout, /4 user \+ 3 built-in defaults/);

  const validJson = runCli(root, ['policy', 'validate', '--json']);
  assert.equal(validJson.status, 0, validJson.stderr);
  const parsed = JSON.parse(validJson.stdout);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.source, 'file');
  assert.equal(parsed.rule_count, 4);
});

test('raytrace policy validate reports defaults when absent and exits 1 on invalid YAML', (t) => {
  const root = makeDir(t);
  const defaultsRun = runCli(root, ['policy', 'validate', '--json']);
  assert.equal(defaultsRun.status, 0, defaultsRun.stderr);
  const defaultsData = JSON.parse(defaultsRun.stdout);
  assert.equal(defaultsData.valid, true);
  assert.equal(defaultsData.source, 'default');
  assert.equal(defaultsData.policy_path, null);

  mkdirSync(join(root, '.raytrace'), { recursive: true });
  writeFileSync(join(root, '.raytrace', 'files.yaml'), 'version: 99\n');

  const badHuman = runCli(root, ['policy', 'validate']);
  assert.equal(badHuman.status, 1);
  assert.match(badHuman.stderr, /Unsupported policy version/);

  const badJson = runCli(root, ['policy', 'validate', '--json']);
  assert.equal(badJson.status, 1);
  const badData = JSON.parse(badJson.stdout);
  assert.equal(badData.valid, false);
  assert.match(badData.error, /Unsupported policy version/);

  const missingExplicit = runCli(root, ['policy', 'validate', '--policy', 'nope.yaml']);
  assert.equal(missingExplicit.status, 1);
  assert.match(missingExplicit.stderr, /not found/);
});

test('raytrace policy check evaluates uniform, operation-scoped, default, and --json decisions', (t) => {
  const root = makeDir(t);
  assert.equal(runCli(root, ['policy', 'init']).status, 0);

  // Uniform deny
  const secret = runCli(root, ['policy', 'check', 'secrets/api.key']);
  assert.equal(secret.status, 0, secret.stderr);
  assert.match(secret.stdout, /^DENY\s+secrets\/api\.key/m);
  assert.match(secret.stdout, /locked read-only \(immutable\); agent file tools denied for read, write/);

  // Operation-scoped deny (migrations/** denies write/delete, allows read/execute)
  const migAll = runCli(root, ['policy', 'check', 'migrations/001.sql']);
  assert.equal(migAll.status, 0, migAll.stderr);
  assert.match(migAll.stdout, /^DENY\s+migrations\/001\.sql/m);
  assert.match(migAll.stdout, /read:\s+allow/);
  assert.match(migAll.stdout, /write:\s+deny/);
  assert.match(migAll.stdout, /delete:\s+deny/);

  const migRead = runCli(root, ['policy', 'check', 'migrations/001.sql', '--op', 'read', '--json']);
  assert.equal(migRead.status, 0, migRead.stderr);
  assert.equal(JSON.parse(migRead.stdout).action, 'allow');

  const migWrite = runCli(root, ['policy', 'check', 'migrations/001.sql', '--op', 'write', '--json']);
  assert.equal(migWrite.status, 0, migWrite.stderr);
  const migWriteData = JSON.parse(migWrite.stdout);
  assert.equal(migWriteData.action, 'deny');
  assert.equal(migWriteData.rule, 'migrations/**');

  // Narrow allow overrides default **/.env* warn
  const envExample = runCli(root, ['policy', 'check', '.env.example', '--json']);
  assert.equal(envExample.status, 0, envExample.stderr);
  assert.equal(JSON.parse(envExample.stdout).action, 'allow');

  // Warn rule
  const prodCfg = runCli(root, ['policy', 'check', 'config/prod/db.yaml', '--json']);
  assert.equal(prodCfg.status, 0, prodCfg.stderr);
  const prodData = JSON.parse(prodCfg.stdout);
  assert.equal(prodData.action, 'warn');
  assert.match(prodData.local_sandbox, /watched/);

  // Built-in default ~/.ssh/** deny
  const sshKey = runCli(root, ['policy', 'check', '~/.ssh/id_rsa', '--op', 'read', '--json']);
  assert.equal(sshKey.status, 0, sshKey.stderr);
  assert.equal(JSON.parse(sshKey.stdout).action, 'deny');
});

test('raytrace policy rejects invalid arguments and suggests typos', (t) => {
  const root = makeDir(t);
  assert.equal(runCli(root, ['policy']).status, 2);
  assert.equal(runCli(root, ['policy', 'check']).status, 2);
  assert.equal(runCli(root, ['policy', 'check', 'a.txt', '--op', 'bogus']).status, 2);
  assert.equal(runCli(root, ['policy', 'validate', 'extra']).status, 2);

  const subTypo = runCli(root, ['policy', 'validte']);
  assert.equal(subTypo.status, 2);
  assert.match(subTypo.stderr, /Did you mean: raytrace policy validate\?/);

  const topTypo = runCli(root, ['polcy']);
  assert.equal(topTypo.status, 2);
  assert.match(topTypo.stderr, /Did you mean: raytrace policy\?/);
});
