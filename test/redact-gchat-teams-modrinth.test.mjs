import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks Google Chat, Microsoft Teams webhooks, and Modrinth tokens in proxy and report', () => {
  const gchat = 'curl -X POST "https://chat.googleapis.com/v1/spaces/AAAABBBB/messages?key=AIzaFakeKeyValue123456&token=secret_chat_token_value"';
  assert.equal(redact(gchat).text, 'curl -X POST "[REDACTED:google_chat_webhook]"');
  assert.equal(redactSecrets(gchat).text, 'curl -X POST "[REDACTED]"');

  const teams = 'curl -X POST https://contoso.webhook.office.com/webhookb2/11111111-1111-1111-1111-111111111111@22222222-2222-2222-2222-222222222222/IncomingWebhook/0123456789abcdef0123456789abcdef/33333333-3333-3333-3333-333333333333';
  assert.equal(redact(teams).text, 'curl -X POST [REDACTED:teams_webhook]');
  assert.equal(redactSecrets(teams).text, 'curl -X POST [REDACTED]');

  const modrinth = 'echo mrp_' + 'AbCdEf1234567890'.repeat(2);
  assert.equal(redact(modrinth).text, 'echo [REDACTED:modrinth_token]');
  assert.equal(redactSecrets(modrinth).text, 'echo [REDACTED]');
});

test('redact preserves non-secret prefixes and docs URLs', () => {
  const safe = 'echo mrp_short https://chat.googleapis.com/ https://webhook.office.com/';
  assert.equal(redact(safe).text, safe);
  assert.equal(redactSecrets(safe).text, safe);
});
