import test from 'node:test';
import assert from 'node:assert/strict';

import { redact } from './redact.mjs';

test('redact masks quoted assignment and spaced-flag secrets containing backslashes', () => {
  for (const [input, secret] of [
    ['PASSWORD="ab\\cdef123456"', 'ab\\cdef123456'],
    ["PASSWORD='ab\\cdef123456'", 'ab\\cdef123456'],
    ['mytool --password "ab\\cdef123456"', 'ab\\cdef123456'],
    ['API_KEY="12345678\\tailSecret"', '12345678\\tailSecret'],
    ['SECRET="ab\\\\cdef123456\\\\"', 'ab\\\\cdef123456\\\\'],
  ]) {
    const out = redact(input).text;
    assert.ok(!out.includes(secret), `leaked secret in: ${out}`);
    assert.ok(!out.includes('tailSecret'), `leaked tail in: ${out}`);
    assert.ok(out.includes('[REDACTED:'), `missing redaction marker in: ${out}`);
  }
});

test('redact keeps non-secret quoted values with backslashes readable', () => {
  const safe = 'GREP_PATTERN="foo\\bar\\baz"';
  assert.equal(redact(safe).text, safe);
});
