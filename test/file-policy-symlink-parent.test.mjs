import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { canonicalizePath, evaluateCallFileViolations, parseFilePolicy } from '../src/file-policy.mjs';

test('a tool path follows symlinks before resolving parent components', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-policy-parent-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'secrets', 'nested'), { recursive: true });
  writeFileSync(join(root, 'secrets', 'key.txt'), 'secret');
  symlinkSync('secrets/nested', join(root, 'link'));
  const candidate = 'link/../key.txt';
  assert.equal(readFileSync(`${root}/${candidate}`, 'utf8'), 'secret');
  const policy = parseFilePolicy('use_defaults: false\ndefault_action: allow\nrules:\n  - pattern: secrets/**\n    action: deny\n');
  for (const path of [candidate, `${root}/${candidate}`, `~/${candidate}`]) {
    const violations = evaluateCallFileViolations({ toolName: 'Read', args: { file_path: path }, filePolicy: policy, workspaceRoot: root, homeDir: root });
    assert.equal(violations.length, 1, path);
    assert.equal(violations[0].canonical_path, realpathSync(join(root, 'secrets', 'key.txt')));
    assert.equal(violations[0].action, 'deny');
  }
});

test('canonicalizePath uses component-walk on POSIX and lexical resolveDangling on win32', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-policy-win32-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'secrets', 'nested'), { recursive: true });
  writeFileSync(join(root, 'secrets', 'key.txt'), 'secret');
  symlinkSync('secrets/nested', join(root, 'link'));

  const relBase = relative(process.cwd(), root);
  assert.equal(
    canonicalizePath('link/../key.txt', { cwd: relBase, workspaceRoot: root, homeDir: root, platform: 'linux' }),
    realpathSync(join(root, 'secrets', 'key.txt')),
  );
  assert.equal(
    canonicalizePath('link/../key.txt', { cwd: relBase, workspaceRoot: root, homeDir: root, platform: 'win32' }),
    join(realpathSync(root), 'key.txt'),
  );
});
