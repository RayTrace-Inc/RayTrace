import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

// Parity guard: provider tokens must be masked both in stored traces
// (canonical redactor) and in report text posted to PR comments.
// Dummy values are built from parts so this file holds nothing a scanner flags.
const TOKENS = [
  ['openrouter', 'sk-' + 'or-' + 'aBcDeFgHiJkLmNoP'],
  ['google', 'AIza' + 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q'],
  ['gitlab', 'glpat-' + 'Ab12Cd34Ef56Gh78Ij90'],
  ['npm', 'npm_' + 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789'],
  ['huggingface', 'hf_' + 'aBcDeFgHiJkLmNoPqRsTuVwXyZ012345'],
  ['stripe webhook', 'whsec_' + 'aBcDeFgHiJkLmNoPqRsT'],
];

for (const [name, token] of TOKENS) {
  test('canonical and report both mask bare ' + name, () => {
    const canonical = redact('out ' + token);
    assert.ok(!canonical.text.includes(token), 'canonical leaked: ' + canonical.text);
    assert.ok(canonical.count >= 1, 'canonical counted nothing');
    const report = redactSecrets('out ' + token);
    assert.ok(!report.text.includes(token), 'report leaked: ' + report.text);
    assert.ok(report.count >= 1, 'report counted nothing');
  });
}
