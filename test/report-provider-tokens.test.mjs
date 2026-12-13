import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks Grafana, Linear, Supabase, and Sentry tokens in proxy and report', () => {
  const grafana = 'echo ' + ['glsa', 'a'.repeat(32), '1234abcd'].join('_');
  assert.equal(redact(grafana).text, 'echo [REDACTED:grafana_token]');
  assert.equal(redactSecrets(grafana).text, 'echo [REDACTED]');

  const linear = 'echo ' + ['lin', 'api', 'b'.repeat(32)].join('_');
  assert.equal(redact(linear).text, 'echo [REDACTED:linear_api_key]');
  assert.equal(redactSecrets(linear).text, 'echo [REDACTED]');

  const supabase = 'echo ' + ['sbp', '0'.repeat(40)].join('_');
  assert.equal(redact(supabase).text, 'echo [REDACTED:supabase_token]');
  assert.equal(redactSecrets(supabase).text, 'echo [REDACTED]');

  const sentry = 'echo ' + ['sntrys', 'eyJpYXQiOjE3MDAwMDAwMDB9', 'c'.repeat(16)].join('_');
  assert.equal(redact(sentry).text, 'echo [REDACTED:sentry_token]');
  assert.equal(redactSecrets(sentry).text, 'echo [REDACTED]');
});

test('redact ignores short/ordinary words sharing prefixes', () => {
  const safe = 'echo glsa_short lin_api_short sbp_short sntrys_short';
  assert.equal(redact(safe).text, safe);
  assert.equal(redactSecrets(safe).text, safe);
});

test('redact masks Sentry sntrys_ base64 tokens containing +, /, and trailing non-word chars', () => {
  const withSlashPlus = 'echo ' + ['sntrys', 'eyJpYXQiOjE3MDAwMDAwMDB9', 'ab+cdEFgh/ijKL=='].join('_');
  assert.equal(redact(withSlashPlus).text, 'echo [REDACTED:sentry_token]');
  assert.equal(redactSecrets(withSlashPlus).text, 'echo [REDACTED]');

  const trailingPlusSlash = 'echo ' + ['sntrys', 'eyJpYXQiOjE3MDAwMDAwMDB9', 'ab+cdEFgh/ijKL/+'].join('_');
  assert.equal(redact(trailingPlusSlash).text, 'echo [REDACTED:sentry_token]');
  assert.equal(redactSecrets(trailingPlusSlash).text, 'echo [REDACTED]');
});
