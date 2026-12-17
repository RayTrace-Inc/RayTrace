import test from 'node:test';
import assert from 'node:assert/strict';

import { redactSecrets } from '../src/report.mjs';

test('redactSecrets stays linear on long hyphenated input without URLs', () => {
  const input = 'a-'.repeat(40000);
  const start = Date.now();
  const out = redactSecrets(input);
  const elapsed = Date.now() - start;
  assert.equal(out.text, input);
  assert.ok(elapsed < 500, `expected linear redaction (<500ms), took ${elapsed}ms`);
});

test('redactSecrets still masks compound schemes like mongodb+srv and git+ssh', () => {
  for (const [cmd, secret] of [
    ['mongodb+srv://admin:Sup3rSecret99@cluster.example.net/db', 'Sup3rSecret99'],
    ['git+ssh://deploy:Sup3rSecret99@git.example.com/repo.git', 'Sup3rSecret99'],
    ['postgres://:Sup3rSecret99@db.example.com:5432/app', 'Sup3rSecret99'],
  ]) {
    const out = redactSecrets(cmd).text;
    assert.ok(!out.includes(secret), `leaked secret in: ${out}`);
    assert.ok(out.includes('[REDACTED]'), `missing [REDACTED] in: ${out}`);
  }
});
