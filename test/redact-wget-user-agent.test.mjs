import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact preserves wget -U user-agent strings with colons in proxy and report', () => {
  const simple = 'wget -U MyApp:1.0 https://example.com';
  assert.equal(redact(simple).text, simple);
  assert.equal(redactSecrets(simple).text, simple);

  const agent = 'wget -U "Mozilla/5.0 (compatible; Bot:2.1)" https://example.com';
  assert.equal(redact(agent).text, agent);
  assert.equal(redactSecrets(agent).text, agent);
});

test('redact still masks curl -U and --proxy-user passwords in proxy and report', () => {
  const shortFlag = 'curl -U proxyuser:proxypass https://example.com';
  assert.equal(redact(shortFlag).text, 'curl -U proxyuser:[REDACTED:authorization] https://example.com');
  assert.equal(redactSecrets(shortFlag).text, 'curl -U proxyuser:[REDACTED] https://example.com');

  const wrapped = '/usr/bin/curl --proxy-user proxyuser:proxypass https://example.com';
  assert.equal(redact(wrapped).text, '/usr/bin/curl --proxy-user proxyuser:[REDACTED:authorization] https://example.com');
  assert.equal(redactSecrets(wrapped).text, '/usr/bin/curl --proxy-user proxyuser:[REDACTED] https://example.com');
});
