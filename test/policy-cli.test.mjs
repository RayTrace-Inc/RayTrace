import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STARTER_POLICY, initPolicy, validatePolicy, checkPolicy } from '../src/policy.mjs';
import { parseFilePolicy } from '../src/file-policy.mjs';

const CLI = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'raytrace-policy-'));
  const home = mkdtempSync(join(tmpdir(), 'raytrace-policy-home-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
  return { root, home };
}

const runCli = (args, { root, home }) => spawnSync(process.execPath, [CLI, ...args], {
  encoding: 'utf8',
  timeout: 15_000,
  cwd: root,
  env: { ...process.env, HOME: home, USERPROFILE: home, RAYTRACE_HOME: home, RAYTRACE_NO_UPDATE_CHECK: '1' },
});

test('the starter policy parses and covers the shapes it documents', () => {
  const policy = parseFilePolicy(STARTER_POLICY);
  assert.equal(policy.version, 1);
  assert.equal(policy.rules.length, 3);
  assert.deepEqual(policy.rules.map((rule) => rule.action), ['allow', 'deny', 'deny']);
  assert.deepEqual(policy.rules[2].operations, ['read', 'execute']);
});

test('policy init writes a starter policy and refuses to overwrite it', (t) => {
  const box = project(t);
  const created = runCli(['policy', 'init'], box);
  assert.equal(created.status, 0, created.stderr);
  assert.match(created.stdout, /created .*\.raytrace\/files\.yaml/);
  const file = join(box.root, '.raytrace', 'files.yaml');
  assert.equal(readFileSync(file, 'utf8'), STARTER_POLICY);

  const again = runCli(['policy', 'init'], box);
  assert.equal(again.status, 2, 'refusing to overwrite is a usage error');
  assert.match(again.stderr, /already exists/);
  assert.equal(readFileSync(file, 'utf8'), STARTER_POLICY, 'the policy on disk is untouched');

  const forced = runCli(['policy', 'init', '--force'], box);
  assert.equal(forced.status, 0, forced.stderr);
  assert.match(forced.stdout, /overwrote /);
});

test('policy validate reports the effective settings of the active policy', (t) => {
  const box = project(t);
  assert.equal(runCli(['policy', 'init'], box).status, 0);
  const ok = runCli(['policy', 'validate', '--json'], box);
  assert.equal(ok.status, 0, ok.stderr);
  const result = JSON.parse(ok.stdout);
  assert.equal(result.valid, true);
  assert.equal(result.source, 'file');
  assert.equal(result.default_action, 'allow');
  assert.equal(result.outside_workspace, 'warn');
  assert.equal(result.rules, 3);

  const human = runCli(['policy', 'validate'], box);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /default_action: allow/);
  assert.match(human.stdout, /rules: 3 user/);
});

test('policy validate fails with the parser message on a broken policy', (t) => {
  const box = project(t);
  mkdirSync(join(box.root, '.raytrace'), { recursive: true });
  writeFileSync(join(box.root, '.raytrace', 'files.yaml'), 'version: 1\nrules:\n  - pattern: "a"\n    action: nope\n');
  const bad = runCli(['policy', 'validate', '--json'], box);
  assert.equal(bad.status, 1, 'an invalid policy exits 1');
  const result = JSON.parse(bad.stdout);
  assert.equal(result.valid, false);
  assert.match(result.error, /action/);

  const human = runCli(['policy', 'validate'], box);
  assert.equal(human.status, 1);
  assert.match(human.stderr, /raytrace policy validate: /);
});

test('policy check decides a path against the policy and exits 1 on deny', (t) => {
  const box = project(t);
  assert.equal(runCli(['policy', 'init'], box).status, 0);

  const denied = runCli(['policy', 'check', 'secrets/id_rsa', '--json'], box);
  assert.equal(denied.status, 1, 'deny is the exit CI gates on');
  const decision = JSON.parse(denied.stdout);
  assert.equal(decision.action, 'deny');
  assert.equal(decision.rule, 'secrets/**');
  assert.equal(decision.source, 'user');
  assert.match(decision.reason, /Secret material/);
  assert.match(decision.canonical_path, /secrets\/id_rsa$/);

  const allowed = runCli(['policy', 'check', '.env.example'], box);
  assert.equal(allowed.status, 0, 'allow exits 0');
  assert.match(allowed.stdout, /^allow {2}\.env\.example/m);

  const warned = runCli(['policy', 'check', '.env'], box);
  assert.equal(warned.status, 0, 'warn is visible but does not gate CI');
  assert.match(warned.stdout, /^warn {2}\.env/m);
  assert.match(warned.stdout, /\*\*\/\.env\*/);

  const ssh = runCli(['policy', 'check', '~/.ssh/id_rsa'], box);
  assert.equal(ssh.status, 1, 'the built-in ~/.ssh/** default denies');
  assert.match(ssh.stdout, /^deny /m);
});

test('policy check honours operations and rejects unknown ones', (t) => {
  const box = project(t);
  assert.equal(runCli(['policy', 'init'], box).status, 0);
  const pem = 'keys/server.pem';
  mkdirSync(join(box.root, 'keys'), { recursive: true });
  writeFileSync(join(box.root, pem), 'x');

  const denied = runCli(['policy', 'check', pem, '--op', 'read'], box);
  assert.equal(denied.status, 1, 'the starter rule denies reads of *.pem');
  assert.match(denied.stdout, /^deny /m);

  const unknown = runCli(['policy', 'check', pem, '--op', 'glance'], box);
  assert.equal(unknown.status, 2, 'a bad operation is a usage error');
  assert.match(unknown.stderr, /Unknown operation/);
});

test('policy without a subcommand or with an unknown one prints usage', (t) => {
  const box = project(t);
  const none = runCli(['policy'], box);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /Usage: raytrace policy init/);
  const bogus = runCli(['policy', 'frobnicate'], box);
  assert.equal(bogus.status, 2);
  assert.match(bogus.stderr, /Unknown policy command/);
});

test('validate and check are usable as plain functions too', () => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-policy-api-'));
  try {
    writeFileSync(join(dir, 'files.yaml'), STARTER_POLICY);
    const described = validatePolicy({ policyPath: join(dir, 'files.yaml'), projectRoot: dir });
    assert.equal(described.valid, true);
    assert.equal(described.rules, 3);

    const decision = checkPolicy('secrets/token', { policyPath: join(dir, 'files.yaml'), projectRoot: dir });
    assert.equal(decision.action, 'deny');

    const missing = validatePolicy({ policyPath: join(dir, 'nope.yaml'), projectRoot: dir });
    assert.equal(missing.valid, false);
    assert.match(missing.error, /not found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('init refuses an invalid target path only through the usual usage error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-policy-init-'));
  try {
    const result = initPolicy({ targetPath: 'custom/files.yml', projectRoot: dir, force: true });
    assert.equal(result.created, true);
    assert.match(result.path, /custom\/files\.yml$/);
    assert.equal(readFileSync(result.path, 'utf8'), STARTER_POLICY);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
