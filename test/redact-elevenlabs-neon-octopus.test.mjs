import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks ElevenLabs, Neon, and Octopus Deploy API keys in proxy and report', () => {
  const elevenlabs = 'echo sk_' + '0123456789abcdef'.repeat(3);
  assert.equal(redact(elevenlabs).text, 'echo [REDACTED:elevenlabs_api_key]');
  assert.equal(redactSecrets(elevenlabs).text, 'echo [REDACTED]');

  const neon = 'echo napi_' + 'AbCdEf1234567890'.repeat(4);
  assert.equal(redact(neon).text, 'echo [REDACTED:neon_api_key]');
  assert.equal(redactSecrets(neon).text, 'echo [REDACTED]');

  const octopus = 'echo API-' + 'ABCDEFGHIJKLMNOP' + '0123456789';
  assert.equal(redact(octopus).text, 'echo [REDACTED:octopus_api_key]');
  assert.equal(redactSecrets(octopus).text, 'echo [REDACTED]');
});

test('redact preserves short identifiers sharing prefixes', () => {
  const safe = 'echo sk_short napi_demo API-SHORT';
  assert.equal(redact(safe).text, safe);
  assert.equal(redactSecrets(safe).text, safe);
});
