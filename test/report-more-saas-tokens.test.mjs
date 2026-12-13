import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks LaunchDarkly sdk-<uuid> tokens in proxy and report', () => {
  const ld = 'echo sdk-12345678-1234-1234-1234-1234567890ab';
  assert.equal(redact(ld).text, 'echo [REDACTED:launchdarkly_sdk_key]');
  assert.equal(redactSecrets(ld).text, 'echo [REDACTED]');
});

test('redact preserves hyphen-prefixed or non-UUID sdk- identifiers', () => {
  const safe = 'echo aws-sdk-12345678-1234-1234-1234-1234567890ab sdk-2.1.0';
  assert.equal(redact(safe).text, safe);
  assert.equal(redactSecrets(safe).text, safe);
});
