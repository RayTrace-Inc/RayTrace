import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks Brevo API/SMTP keys and Cerebras API keys in proxy and report', () => {
  const brevo = 'echo xkeysib-' + 'a1b2c3d4'.repeat(8) + '-AbCdEf1234567890';
  assert.equal(redact(brevo).text, 'echo [REDACTED:brevo_api_key]');
  assert.equal(redactSecrets(brevo).text, 'echo [REDACTED]');

  const brevoSmtp = 'echo xsmtpsib-' + '01234567'.repeat(8) + '-ZyXwVu9876543210';
  assert.equal(redact(brevoSmtp).text, 'echo [REDACTED:brevo_api_key]');
  assert.equal(redactSecrets(brevoSmtp).text, 'echo [REDACTED]');

  const cerebras = 'echo csk-' + 'AbCdEf1234567890'.repeat(3);
  assert.equal(redact(cerebras).text, 'echo [REDACTED:cerebras_api_key]');
  assert.equal(redactSecrets(cerebras).text, 'echo [REDACTED]');
});

test('redact preserves short or prefixed non-secret identifiers', () => {
  const safe = 'echo xkeysib-demo xsmtpsib-demo csk-short my-csk-' + 'a'.repeat(48);
  assert.equal(redact(safe).text, safe);
  assert.equal(redactSecrets(safe).text, safe);
});
