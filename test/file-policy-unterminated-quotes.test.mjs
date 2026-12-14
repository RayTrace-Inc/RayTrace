import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFilePolicy } from '../src/file-policy.mjs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
test('invalid quoted policy patterns are rejected by the real CLI', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'file-policy-quote-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'policy.yaml');
  writeFileSync(file, 'rules:\n  - pattern: "secrets/**\n    action: deny\n');
  const result = spawnSync(process.execPath, [cli, 'policy', 'validate', '--policy', file], { encoding: 'utf8' });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /unterminated quoted policy value/i);
});
test('quoted scalar and list values reject incomplete and trailing text', () => {
  for (const pattern of ['"secrets/**', "'secrets/**", '"secrets/**"junk']) {
    assert.throws(() => parseFilePolicy(`rules:\n  - pattern: ${pattern}\n    action: deny\n`), /quoted policy/i);
  }
  assert.throws(() => parseFilePolicy('rules:\n  - pattern: secrets/**\n    action: deny\n    operations: ["read, write]\n'), /unterminated quoted policy/i);
  assert.equal(parseFilePolicy('rules:\n  - pattern: "secrets/**"\n    action: deny\n').rules[0].pattern, 'secrets/**');
  assert.equal(parseFilePolicy("rules:\n  - pattern: 'owner''s/**'\n    action: deny\n").rules[0].pattern, "owner's/**");
});
