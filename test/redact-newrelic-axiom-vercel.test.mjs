import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks New Relic, Axiom, and Vercel tokens in proxy and report', () => {
  const newrelic = 'echo NRAK-' + 'A1B2C3D4E5F6G7H8I9J0K1L2M3N';
  assert.equal(redact(newrelic).text, 'echo [REDACTED:newrelic_api_key]');
  assert.equal(redactSecrets(newrelic).text, 'echo [REDACTED]');

  const axiom = 'echo xaat-12345678-1234-1234-1234-1234567890ab';
  assert.equal(redact(axiom).text, 'echo [REDACTED:axiom_token]');
  assert.equal(redactSecrets(axiom).text, 'echo [REDACTED]');

  const vercel = 'echo vcp_' + 'AbCdEf1234567890'.repeat(3);
  assert.equal(redact(vercel).text, 'echo [REDACTED:vercel_token]');
  assert.equal(redactSecrets(vercel).text, 'echo [REDACTED]');
});

test('redact preserves short identifiers sharing prefixes', () => {
  const safe = 'echo NRAK-SHORT xaat-demo vcp_short';
  assert.equal(redact(safe).text, safe);
  assert.equal(redactSecrets(safe).text, safe);
});
