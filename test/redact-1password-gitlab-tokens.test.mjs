import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks 1Password service account tokens in proxy and report', () => {
  const ops = 'echo ops_eyJ' + 'AbCdEf1234567890'.repeat(8) + '==';
  assert.equal(redact(ops).text, 'echo [REDACTED:onepassword_token]');
  assert.equal(redactSecrets(ops).text, 'echo [REDACTED]');
});

test('redact preserves short identifiers sharing ops_eyJ prefix', () => {
  const safe = 'echo ops_eyJshort ops_demo';
  assert.equal(redact(safe).text, safe);
  assert.equal(redactSecrets(safe).text, safe);
});
