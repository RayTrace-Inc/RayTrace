import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks doctl auth -t, conan user -p, and Doppler tokens in proxy and report', () => {
  const doctlCmd = 'doctl auth init -t custom-do-token-value';
  assert.equal(redact(doctlCmd).text, 'doctl auth init -t [REDACTED:secret]');
  assert.equal(redactSecrets(doctlCmd).text, 'doctl auth init -t [REDACTED]');

  const conanCmd = 'conan user -p supersecret123 -r myremote alice';
  assert.equal(redact(conanCmd).text, 'conan user -p [REDACTED:secret] -r myremote alice');
  assert.equal(redactSecrets(conanCmd).text, 'conan user -p [REDACTED] -r myremote alice');

  const dopplerCmd = 'doppler configure set token dp.st.prd.abcdef1234567890abcdef1234';
  assert.equal(redact(dopplerCmd).text, 'doppler configure set token [REDACTED:doppler_token]');
  assert.equal(redactSecrets(dopplerCmd).text, 'doppler configure set token [REDACTED]');
});

test('redact preserves non-auth doctl -t flags, conan non-user commands, and env refs', () => {
  const doctlOther = 'doctl compute droplet list -t 120';
  assert.equal(redact(doctlOther).text, doctlOther);
  assert.equal(redactSecrets(doctlOther).text, doctlOther);

  const conanOther = 'conan install . -p:b default';
  assert.equal(redact(conanOther).text, conanOther);
  assert.equal(redactSecrets(conanOther).text, conanOther);

  const doctlEnv = 'doctl auth init -t $DO_API_TOKEN';
  assert.equal(redact(doctlEnv).text, doctlEnv);
  assert.equal(redactSecrets(doctlEnv).text, doctlEnv);
});
