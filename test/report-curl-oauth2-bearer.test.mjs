import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks curl --oauth2-bearer without corrupting the flag name in proxy and report', () => {
  const longToken = 'curl --oauth2-bearer custom_oauth2_bearer_token https://api.example.com';
  assert.equal(redact(longToken).text, 'curl --oauth2-bearer [REDACTED:authorization] https://api.example.com');
  assert.equal(redactSecrets(longToken).text, 'curl --oauth2-bearer [REDACTED] https://api.example.com');

  const shortToken = 'curl --oauth2-bearer mytoken123456 https://api.example.com';
  assert.equal(redact(shortToken).text, 'curl --oauth2-bearer [REDACTED:secret] https://api.example.com');
  assert.equal(redactSecrets(shortToken).text, 'curl --oauth2-bearer [REDACTED] https://api.example.com');

  const eqForm = 'curl --oauth2-bearer=mytoken123456 https://api.example.com';
  assert.equal(redact(eqForm).text, 'curl --oauth2-bearer=[REDACTED:secret] https://api.example.com');
  assert.equal(redactSecrets(eqForm).text, 'curl --oauth2-bearer=[REDACTED] https://api.example.com');

  const authBearer = 'deploy --auth-bearer custom_auth_bearer_token';
  assert.equal(redact(authBearer).text, 'deploy --auth-bearer [REDACTED:authorization]');
  assert.equal(redactSecrets(authBearer).text, 'deploy --auth-bearer [REDACTED]');
});

test('redact preserves curl --oauth2-bearer $VAR references', () => {
  const envRef = 'curl --oauth2-bearer $OAUTH_TOKEN https://api.example.com';
  assert.equal(redact(envRef).text, envRef);
  assert.equal(redactSecrets(envRef).text, envRef);
});
