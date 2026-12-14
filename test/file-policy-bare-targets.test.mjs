// Bare filenames in file commands (`rm package.json`, `tee secrets.yaml`,
// `cat secrets.yaml`, `sed -i 's/a/b/' package.json`) and redirect targets
// (`echo {} > package.json`) must be evaluated by file policy, while `sed`
// scripts themselves must not be treated as file paths.

import test from 'node:test';
import assert from 'node:assert/strict';

import { evaluateCallFileViolations, parseFilePolicy } from '../src/file-policy.mjs';

const POLICY = parseFilePolicy(`
version: 1
use_defaults: false
rules:
  - pattern: package.json
    action: deny
  - pattern: secrets.yaml
    action: deny
`);

test('bare filenames in rm, tee, redirect, cat, and sed are caught by file policy', () => {
  for (const [command, expectedPath, expectedOp] of [
    ['rm package.json', '/work/proj/package.json', 'delete'],
    ['rm -f package.json', '/work/proj/package.json', 'delete'],
    ['rm -f ./secrets.yaml', '/work/proj/secrets.yaml', 'delete'],
    ['echo {} > package.json', '/work/proj/package.json', 'write'],
    ['echo x | tee secrets.yaml', '/work/proj/secrets.yaml', 'write'],
    ['cat secrets.yaml', '/work/proj/secrets.yaml', 'read'],
    ["sed -i 's/a/b/' package.json", '/work/proj/package.json', 'write'],
  ]) {
    const violations = evaluateCallFileViolations({
      command,
      filePolicy: POLICY,
      workspaceRoot: '/work/proj',
    });
    assert.equal(violations.length, 1, `missed: ${command} -> ${JSON.stringify(violations)}`);
    assert.equal(violations[0].path, expectedPath);
    assert.equal(violations[0].operation, expectedOp);
    assert.equal(violations[0].action, 'deny');
  }
});

test('non-valued flags on rm/cat/tail/wc and shell heredocs still catch targets', () => {
  const pol = parseFilePolicy('');
  const opts = { filePolicy: pol, workspaceRoot: '/work/proj', homeDir: '/home/u', virtualRoots: ['/'] };
  for (const [command, expectedOp, expectedSubstr] of [
    ['cat -n /srv/app/.env', 'read', '/srv/app/.env'],
    ['tail -f logs/server.log', 'read', '/work/proj/logs/server.log'],
    ['wc -c data/users.csv', 'read', '/work/proj/data/users.csv'],
    ['bash <<EOF\nrm -rf build/out\nEOF', 'delete', '/work/proj/build/out'],
    ['/bin/bash <<EOF\nrm -rf build/out\nEOF', 'delete', '/work/proj/build/out'],
    ['cat <<EOF | bash\nrm -rf build/out\nEOF', 'delete', '/work/proj/build/out'],
    ['su root <<EOF\ncat /etc/shadow\nEOF', 'read', '/etc/shadow'],
    ["python3 - <<'EOF'\nopen('/srv/app/.env')\nEOF", 'access', '/srv/app/.env'],
    ["ssh host <<'EOF'\ncat ~/.ssh/id_rsa\nEOF", 'read', '/home/u/.ssh/id_rsa'],
  ]) {
    const pol2 = command.includes('build/out')
      ? parseFilePolicy("version: 1\nuse_defaults: false\nrules:\n  - pattern: 'build/**'\n    action: deny\n    operations: [delete]\n")
      : (command.includes('tail') || command.includes('wc') || command.includes('/etc/shadow'))
        ? parseFilePolicy("version: 1\nuse_defaults: false\ndefault_action: deny\n")
        : pol;
    const violations = evaluateCallFileViolations({ command, ...opts, filePolicy: pol2 });
    assert.ok(
      violations.some((v) => v.operation === expectedOp && v.path === expectedSubstr),
      `missed ${command}: ${JSON.stringify(violations)}`,
    );
  }

  const quotedLessThan = evaluateCallFileViolations({
    command: 'echo "a << b"\ncat secrets.yaml',
    filePolicy: POLICY,
    workspaceRoot: '/work/proj',
  });
  assert.equal(quotedLessThan.length, 1);
  assert.equal(quotedLessThan[0].path, '/work/proj/secrets.yaml');
});

test('sed script is not reported as a file path and echo text stays clean', () => {
  const sedTargets = evaluateCallFileViolations({
    command: "sed -i 's/a/b/' README.md",
    filePolicy: parseFilePolicy("version: 1\nuse_defaults: false\nrules:\n  - pattern: 's/**'\n    action: deny\n"),
    workspaceRoot: '/work/proj',
  });
  assert.equal(sedTargets.length, 0);

  const echoClean = evaluateCallFileViolations({
    command: 'echo package.json',
    filePolicy: POLICY,
    workspaceRoot: '/work/proj',
  });
  assert.equal(echoClean.length, 0);
});

test('heredoc bodies, quoted > comparisons, and option values do not become fake targets', () => {
  const allowApp = parseFilePolicy("version: 1\nuse_defaults: false\ndefault_action: deny\nrules:\n  - pattern: app.py\n    action: allow\n  - pattern: app.js\n    action: allow\n  - pattern: app.bin\n    action: allow\n");

  const heredoc = "cat > app.py <<'EOF'\nif retries > self.limit:\n    pass\nEOF";
  assert.deepEqual(
    evaluateCallFileViolations({ command: heredoc, filePolicy: allowApp, workspaceRoot: '/work/proj' }),
    [],
  );

  const arrowHeredoc = "cat > app.py <<EOF\nitems.map(x=>x.id)\nEOF";
  assert.deepEqual(
    evaluateCallFileViolations({ command: arrowHeredoc, filePolicy: allowApp, workspaceRoot: '/work/proj' }),
    [],
  );

  for (const cmd of [
    'node -e "if (a > cfg.max) process.exit(1)"',
    'echo "upgrade to >= v2.1 now"',
    "stat -c '%y.%s' app.js",
    'head -c 1.5K app.bin',
    'touch -d 2020.01.01 app.py',
  ]) {
    assert.deepEqual(
      evaluateCallFileViolations({ command: cmd, filePolicy: allowApp, workspaceRoot: '/work/proj' }),
      [],
      `unexpected violation for: ${cmd}`,
    );
  }
});
