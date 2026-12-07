import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { redact, secretAssignmentPattern } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

// Anti-drift guard: provider patterns live only in `proxy/redact.mjs`;
// src/report.mjs layers its rules over the canonical redact(). Dummy
// values are built from parts so this file holds nothing a scanner flags.
const TOKENS = [
  ['github classic', 'ghp_' + 'a1Bc'.repeat(10)],
  ['github fine-grained', 'github_pat_' + 'a1Bc'.repeat(16)],
  ['anthropic', 'sk-ant-' + 'a1Bc'.repeat(6)],
  ['openrouter', 'sk-or-' + 'a1Bc'.repeat(5)],
  ['openai', 'sk-proj-' + 'a1Bc'.repeat(6)],
  ['stripe', 'sk_live_' + 'a1Bc'.repeat(5)],
  ['stripe webhook', 'whsec_' + 'a1Bc'.repeat(5)],
  ['slack token', 'xoxb-' + '1234567890'],
  ['slack webhook', 'https://hooks.slack.com/services/' + 'T0123ABCD/B0456EFGH/aBcDeFgHiJkLmNoPqRsTuVwX'],
  ['aws access key', 'AKIA' + '1234567890ABCDEF'],
  ['jwt', 'eyJhbGciOiJIUzI1NiJ9' + '.eyJzdWIiOiIxMjM0NTY3ODkwIn0' + '.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'],
  ['google', 'AIza' + 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q'],
  ['gitlab', 'glpat-' + 'a1Bc'.repeat(6)],
  ['npm', 'npm_' + 'a1Bc'.repeat(9)],
  ['huggingface', 'hf_' + 'a1Bc'.repeat(8)],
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

test('report assignment pattern shares the canonical shape with ampersand stop-char', () => {
  const canonical = secretAssignmentPattern().source;
  const report = secretAssignmentPattern(8, null, { stopChars: '&' }).source;
  assert.equal(report.replace('&]{8,})', ']{8,})'), canonical);
});

test('provider secret patterns live only in proxy/redact.mjs', () => {
  const needles = ['sk-ant-', 'sk-or-', 'gh[pousr]_', 'AIza', 'glpat-', 'whsec_', 'npm_[', 'hf_['];
  const allowed = join('proxy', 'redact.mjs');
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.mjs') && !entry.name.endsWith('.test.mjs')) {
        const text = readFileSync(path, 'utf8');
        for (const needle of needles) {
          if (text.includes(needle) && path !== allowed) offenders.push(path + ' contains ' + needle);
        }
      }
    }
  };
  walk('src');
  walk('proxy');
  assert.deepEqual(offenders, []);
});
