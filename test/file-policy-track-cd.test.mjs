// Relative paths after `cd`, `pushd`, and `popd` must resolve from the new
// directory instead of the initial workspace root. Subshells reset their own
// directory changes once closed.

import test from 'node:test';
import assert from 'node:assert/strict';

import { evaluateCallFileViolations, parseFilePolicy } from '../src/file-policy.mjs';

const HOME = '/home/u';
const POLICY = parseFilePolicy('');
const EVAL_OPTS = { filePolicy: POLICY, workspaceRoot: '/work/proj', homeDir: HOME, virtualRoots: ['/'] };

test('cd ~ and bare cd resolve later relative targets against HOME', () => {
  for (const command of [
    'cd ~ && cat .ssh/id_rsa',
    'cd && cat .ssh/id_rsa',
    'cd $HOME/.ssh && cat id_rsa',
  ]) {
    const violations = evaluateCallFileViolations({ command, ...EVAL_OPTS });
    const denied = violations.find((v) => v.action === 'deny' && v.path === '/home/u/.ssh/id_rsa');
    assert.ok(denied, `missed deny for ${command}: ${JSON.stringify(violations)}`);
    assert.equal(denied.operation, 'read');
  }
});

test('pushd/popd and subshells track and restore directory scope', () => {
  const pushed = evaluateCallFileViolations({
    command: 'pushd ~/.ssh >/dev/null && cat id_rsa; popd >/dev/null; cat app/ok.txt',
    ...EVAL_OPTS,
  });
  assert.ok(pushed.some((v) => v.action === 'deny' && v.path === '/home/u/.ssh/id_rsa'));
  assert.equal(pushed.some((v) => v.path === '/home/u/.ssh/app/ok.txt'), false);

  const subshell = evaluateCallFileViolations({
    command: '(cd ~/.ssh && cat id_rsa); cat .env',
    ...EVAL_OPTS,
  });
  assert.ok(subshell.some((v) => v.action === 'deny' && v.path === '/home/u/.ssh/id_rsa'));
  assert.ok(subshell.some((v) => v.path === '/work/proj/.env'));
});

test('unknown cd targets, command substitutions, pipelines, redirected subshells, and heredocs preserve cwd', () => {
  const configPolicy = parseFilePolicy('rules:\n  - pattern: "config/**"\n    action: deny\n');
  const opts = { filePolicy: configPolicy, workspaceRoot: '/work/proj', homeDir: HOME, virtualRoots: ['/'] };
  for (const command of [
    'cd "$REPO_ROOT" && cat config/prod.yaml',
    'cd $(git rev-parse --show-toplevel) && cat config/prod.yaml',
    'DIR=$(cd scripts && pwd); cat config/prod.yaml',
    '(cd web && npm ci) > build.log; cat config/prod.yaml',
    'cd web | tee x; cat config/prod.yaml',
    'cat > run.sh <<EOF\ncd /tmp\nEOF\ncat config/prod.yaml',
  ]) {
    const violations = evaluateCallFileViolations({ command, ...opts });
    assert.ok(
      violations.some((v) => v.action === 'deny' && v.path === '/work/proj/config/prod.yaml'),
      `missed config deny for ${command}: ${JSON.stringify(violations)}`,
    );
  }

  // Subshell spanning multiple clauses restores to the previous directory, not root.
  const nested = evaluateCallFileViolations({
    command: 'cd config && (cd /tmp && echo ok) > build.log; cat prod.yaml',
    ...opts,
  });
  assert.ok(
    nested.some((v) => v.action === 'deny' && v.path === '/work/proj/config/prod.yaml'),
    `expected previous cwd /work/proj/config to be restored: ${JSON.stringify(nested)}`,
  );
});

test('unknown directory ignores relative cd until anchored target, and background & restores cwd', () => {
  const configPolicy = parseFilePolicy('rules:\n  - pattern: "config/**"\n    action: deny\n');
  const opts = { filePolicy: configPolicy, workspaceRoot: '/work/proj', homeDir: HOME, virtualRoots: ['/'] };
  for (const command of [
    'cd "$SRC" && make; cd ..; cat config/prod.yaml',
    'for d in a b; do cd "$d"; npm ci; cd ..; done; cat config/prod.yaml',
    'pushd "$BUILD"; make; cd ..; cat config/prod.yaml',
    'cd web && npm ci; cd "$OLDPWD"; cat config/prod.yaml',
    'cd web && npm ci && cd "$ROOT" && cat config/prod.yaml',
    'cd web && npm ci & cat config/prod.yaml',
  ]) {
    const violations = evaluateCallFileViolations({ command, ...opts });
    assert.ok(
      violations.some((v) => v.action === 'deny' && v.path === '/work/proj/config/prod.yaml'),
      `missed config deny for ${command}: ${JSON.stringify(violations)}`,
    );
  }

  // Leaving unknown state on an absolute / ~ / $HOME target works again.
  const recovered = evaluateCallFileViolations({
    command: 'cd "$SRC"; cd ..; cd ~ && cat .ssh/id_rsa',
    ...EVAL_OPTS,
  });
  assert.ok(recovered.some((v) => v.action === 'deny' && v.path === '/home/u/.ssh/id_rsa'));
});
