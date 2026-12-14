// `redactSecrets` in src/report.mjs must mask kubeconfig `client-key-data`
// private keys and short empty-user URL passwords (`scheme://:pass@host`) the
// same way `proxy/redact.mjs` does.

import test from 'node:test';
import assert from 'node:assert/strict';

import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('report redacts kubeconfig client-key-data and short empty-user URL passwords like proxy', () => {
  for (const [input, secret] of [
    ['client-key-data: MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgw', 'MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgw'],
    ['"client-key-data": "MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgw=="', 'MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgw'],
    ['https://:secret1@host', 'secret1'],
    ['redis://:pass@localhost:6379', 'pass'],
  ]) {
    assert.equal(redact(input).text.includes(secret), false, `proxy leaked: ${input}`);
    assert.equal(redactSecrets(input).text.includes(secret), false, `report leaked: ${input}`);
  }
});

test('non-secret URLs without empty-user password remain readable', () => {
  for (const ok of [
    'https://example.com/path',
    'https://user@example.com/path',
    'https://:$PASS@host',
  ]) {
    assert.equal(redactSecrets(ok).text, ok);
  }
});
