import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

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

test('raytrace policy init creates starter policy, refuses overwrite without --force, supports --path, and validates cleanly', (t) => {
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

  // Custom --path target
  const custom = runCli(root, ['policy', 'init', '--path', 'custom-policy.yaml']);
  assert.equal(custom.status, 0, custom.stderr);
  assert.ok(existsSync(join(root, 'custom-policy.yaml')));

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

test('raytrace policy validate reports defaults when absent and exits 1 on invalid YAML or missing explicit file', (t) => {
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

test('raytrace policy check evaluates uniform, operation-scoped, default, --policy, and --json decisions', (t) => {
  const root = makeDir(t);
  assert.equal(runCli(root, ['policy', 'init']).status, 0);

  // Uniform deny
  const secret = runCli(root, ['policy', 'check', 'secrets/api.key']);
  assert.equal(secret.status, 0, secret.stderr);
  assert.match(secret.stdout, /^DENY\s+secrets\/api\.key/m);
  assert.match(secret.stdout, /rule:\s+secrets\/\*\* \(user\)/);
  assert.match(secret.stdout, /scope:\s+inside workspace/);

  // Operation-scoped deny (migrations/** denies write/delete, allows read/execute/access)
  const migAll = runCli(root, ['policy', 'check', 'migrations/001.sql']);
  assert.equal(migAll.status, 0, migAll.stderr);
  assert.match(migAll.stdout, /^DENY\s+migrations\/001\.sql/m);
  assert.match(migAll.stdout, /read:\s+allow/);
  assert.match(migAll.stdout, /write:\s+deny/);
  assert.match(migAll.stdout, /delete:\s+deny/);
  assert.match(migAll.stdout, /access:\s+allow/);

  const migRead = runCli(root, ['policy', 'check', 'migrations/001.sql', '--op', 'read', '--json']);
  assert.equal(migRead.status, 0, migRead.stderr);
  assert.equal(JSON.parse(migRead.stdout).action, 'allow');

  // 'access' is a valid operation and must be included in the per-op output
  const migAccess = runCli(root, ['policy', 'check', 'migrations/001.sql', '--op', 'access', '--json']);
  assert.equal(migAccess.status, 0, migAccess.stderr);
  assert.equal(JSON.parse(migAccess.stdout).action, 'allow');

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
  assert.equal(prodData.inside_workspace, true);

  // Built-in default ~/.ssh/** deny (outside workspace)
  const sshKey = runCli(root, ['policy', 'check', '~/.ssh/id_rsa', '--op', 'read', '--json']);
  assert.equal(sshKey.status, 0, sshKey.stderr);
  const sshData = JSON.parse(sshKey.stdout);
  assert.equal(sshData.action, 'deny');
  assert.equal(sshData.outside_workspace, true);

  // Explicit --policy flag
  const altFile = join(root, 'alt.yaml');
  writeFileSync(altFile, 'version: 1\nrules:\n  - pattern: "secrets/**"\n    action: allow\n');
  const altCheck = runCli(root, ['policy', 'check', 'secrets/api.key', '--policy', altFile, '--json']);
  assert.equal(altCheck.status, 0, altCheck.stderr);
  assert.equal(JSON.parse(altCheck.stdout).action, 'allow');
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
