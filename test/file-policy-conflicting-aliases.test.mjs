import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFilePolicy } from '../src/file-policy.mjs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
test('policy CLI rejects conflicting path aliases instead of discarding one', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'file-policy-alias-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'policy.yaml');
  writeFileSync(file, 'rules:\n  - pattern: public/**\n    glob: secrets/**\n    action: deny\n');
  const result = spawnSync(process.execPath, [cli, 'policy', 'validate', '--policy', file], { encoding: 'utf8' });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /conflicting "pattern" and "glob"/i);
});
test('matching aliases are accepted while blank or distinct aliases fail', () => {
  const policy = (a, b) => `rules:\n  - pattern: ${a}\n    glob: ${b}\n    action: deny\n`;
  assert.equal(parseFilePolicy(policy('secrets/', 'secrets/**')).rules[0].pattern, 'secrets/**');
  assert.equal(parseFilePolicy(policy('secrets/**', 'secrets/**')).rules.length, 1);
  for (const [a, b] of [['public/**', 'secrets/**'], ['', 'secrets/**'], ['secrets/**', '']]) {
    assert.throws(() => parseFilePolicy(policy(a, b)), /conflicting "pattern" and "glob"/);
  }
  assert.equal(parseFilePolicy('rules:\n  - glob: secrets/**\n    action: deny\n').rules[0].pattern, 'secrets/**');
});
