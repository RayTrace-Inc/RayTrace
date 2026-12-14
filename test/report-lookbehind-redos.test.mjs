// A lookbehind with an unbounded `\s+` rescans every whitespace run in the
// input: `redactSecrets(' '.repeat(40000))` took 4.5 s, and every report scans
// the whole command text. `\s{1,32}` covers the separator a CLI allows and is
// linear.
import test from 'node:test';
import assert from 'node:assert/strict';
import { redactSecrets } from '../src/report.mjs';

const SECRET = 'aB3dE5fG7hJ9kLmN2pQ4rS6tU8vWxYz';

test('a long whitespace run is linear, not quadratic', () => {
  // 40 000 spaces took 4.5 s before the bound; a quadratic scan on this input
  // is seconds, a linear one is milliseconds.
  for (const input of [' '.repeat(40000), '\t'.repeat(20000), '\n'.repeat(20000)]) {
    const started = Date.now();
    redactSecrets(input);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1000, `${input.length} chars took ${elapsed} ms`);
  }
});

test('the bounded separator still masks a normal and a padded value', () => {
  assert.equal(redactSecrets(`aws configure set aws_secret_access_key ${SECRET}`).text,
    'aws configure set aws_secret_access_key [REDACTED]');
  assert.equal(redactSecrets(`redis-cli -a ${SECRET}`).text, 'redis-cli -a [REDACTED]');
  assert.equal(redactSecrets(`az storage show --account-key ${SECRET}`).text,
    'az storage show --account-key [REDACTED]');
});
