import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks HubSpot and Airtable tokens in proxy and report', () => {
  const hubspot = 'echo ' + ['pat', 'na1', '12345678', '1234', '1234', '1234', '1234567890ab'].join('-');
  assert.equal(redact(hubspot).text, 'echo [REDACTED:hubspot_token]');
  assert.equal(redactSecrets(hubspot).text, 'echo [REDACTED]');

  const airtable = 'echo pat' + 'A'.repeat(14) + '.' + 'b'.repeat(64);
  assert.equal(redact(airtable).text, 'echo [REDACTED:airtable_token]');
  assert.equal(redactSecrets(airtable).text, 'echo [REDACTED]');
});

test('redact preserves short identifiers sharing prefixes', () => {
  const safe = 'echo pat-na1-short patDemo.1234';
  assert.equal(redact(safe).text, safe);
  assert.equal(redactSecrets(safe).text, safe);
});
