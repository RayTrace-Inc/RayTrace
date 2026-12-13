import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks Postman, Databricks, Perplexity, and PlanetScale tokens in proxy and report', () => {
  const postman = 'echo ' + ['PMAK', 'a'.repeat(24), 'b'.repeat(34)].join('-');
  assert.equal(redact(postman).text, 'echo [REDACTED:postman_api_key]');
  assert.equal(redactSecrets(postman).text, 'echo [REDACTED]');

  const databricks = 'echo dapi' + 'a'.repeat(32) + '-2';
  assert.equal(redact(databricks).text, 'echo [REDACTED:databricks_token]');
  assert.equal(redactSecrets(databricks).text, 'echo [REDACTED]');

  const perplexity = 'echo pplx-' + 'a'.repeat(48);
  assert.equal(redact(perplexity).text, 'echo [REDACTED:perplexity_key]');
  assert.equal(redactSecrets(perplexity).text, 'echo [REDACTED]');

  const planetscale = 'echo pscale_tkn_' + 'a'.repeat(32);
  assert.equal(redact(planetscale).text, 'echo [REDACTED:planetscale_token]');
  assert.equal(redactSecrets(planetscale).text, 'echo [REDACTED]');
});

test('redact preserves short/ordinary strings sharing prefixes', () => {
  const safe = 'echo PMAK-short dapi_short pplx-short pscale_tkn_short';
  assert.equal(redact(safe).text, safe);
  assert.equal(redactSecrets(safe).text, safe);
});
