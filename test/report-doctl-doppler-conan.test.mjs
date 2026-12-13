import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks doctl -t across commands, conan user/remote -p, and Doppler tokens', () => {
  const doctlAuth = 'doctl auth init -t custom-do-token-value';
  assert.equal(redact(doctlAuth).text, 'doctl auth init -t [REDACTED:secret]');
  assert.equal(redactSecrets(doctlAuth).text, 'doctl auth init -t [REDACTED]');

  const doctlPersistent = 'doctl compute droplet list -t custom-do-token-value';
  assert.equal(redact(doctlPersistent).text, 'doctl compute droplet list -t [REDACTED:secret]');
  assert.equal(redactSecrets(doctlPersistent).text, 'doctl compute droplet list -t [REDACTED]');

  const conanUser = 'conan user -p supersecret123 -r myremote alice';
  assert.equal(redact(conanUser).text, 'conan user -p [REDACTED:secret] -r myremote alice');
  assert.equal(redactSecrets(conanUser).text, 'conan user -p [REDACTED] -r myremote alice');

  const conanRemoteLogin = 'conan remote login myremote alice -p supersecret123';
  assert.equal(redact(conanRemoteLogin).text, 'conan remote login myremote alice -p [REDACTED:secret]');
  assert.equal(redactSecrets(conanRemoteLogin).text, 'conan remote login myremote alice -p [REDACTED]');

  const dopplerCmd = 'doppler configure set token dp.st.prd.abcdef1234567890abcdef1234';
  assert.equal(redact(dopplerCmd).text, 'doppler configure set token [REDACTED:doppler_token]');
  assert.equal(redactSecrets(dopplerCmd).text, 'doppler configure set token [REDACTED]');
});

test('redact preserves non-auth conan commands and env refs', () => {
  const conanOther = 'conan install . -p:b default';
  assert.equal(redact(conanOther).text, conanOther);
  assert.equal(redactSecrets(conanOther).text, conanOther);

  const doctlEnv = 'doctl auth init -t $DO_API_TOKEN';
  assert.equal(redact(doctlEnv).text, doctlEnv);
  assert.equal(redactSecrets(doctlEnv).text, doctlEnv);
});
