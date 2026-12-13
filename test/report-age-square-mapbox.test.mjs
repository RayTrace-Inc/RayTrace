import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks age secret keys, Square tokens, and Mapbox secret tokens in proxy and report', () => {
  const ageKey = 'echo AGE-SECRET-KEY-1' + 'Q'.repeat(58);
  assert.equal(redact(ageKey).text, 'echo [REDACTED:age_secret_key]');
  assert.equal(redactSecrets(ageKey).text, 'echo [REDACTED]');

  const squareAccess = 'echo sq0atp-' + 'a'.repeat(22);
  assert.equal(redact(squareAccess).text, 'echo [REDACTED:square_token]');
  assert.equal(redactSecrets(squareAccess).text, 'echo [REDACTED]');

  const squareOauth = 'echo sq0csp-' + 'b'.repeat(43);
  assert.equal(redact(squareOauth).text, 'echo [REDACTED:square_token]');
  assert.equal(redactSecrets(squareOauth).text, 'echo [REDACTED]');

  const mapbox = 'echo sk.eyJ1IjoiZGVtbyJ9.' + 'c'.repeat(24);
  assert.equal(redact(mapbox).text, 'echo [REDACTED:mapbox_token]');
  assert.equal(redactSecrets(mapbox).text, 'echo [REDACTED]');
});

test('redact preserves public Mapbox pk.eyJ tokens and short prefixes', () => {
  const mapboxPublic = 'echo pk.eyJ1IjoiZGVtbyJ9.' + 'c'.repeat(24);
  assert.equal(redact(mapboxPublic).text, mapboxPublic);
  assert.equal(redactSecrets(mapboxPublic).text, mapboxPublic);

  const short = 'echo sq0atp-demo sk.eyJdemo AGE-SECRET-KEY-short';
  assert.equal(redact(short).text, short);
  assert.equal(redactSecrets(short).text, short);
});
