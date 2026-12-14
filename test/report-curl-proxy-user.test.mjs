import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks curl -U proxyuser:password in proxy and report while keeping username readable', () => {
  const spaced = 'curl -U proxyuser:proxypass123 https://api.example.com';
  assert.equal(redact(spaced).text, 'curl -U proxyuser:[REDACTED:authorization] https://api.example.com');
  assert.equal(redactSecrets(spaced).text, 'curl -U proxyuser:[REDACTED] https://api.example.com');

  const glued = 'curl -Uproxyuser:proxypass123 https://api.example.com';
  assert.equal(redact(glued).text, 'curl -Uproxyuser:[REDACTED:authorization] https://api.example.com');
  assert.equal(redactSecrets(glued).text, 'curl -Uproxyuser:[REDACTED] https://api.example.com');
});

test('redact preserves curl -U $VAR, user-only -U, and wget -U user-agent strings', () => {
  const envRef = 'curl -U proxyuser:$PROXY_PASS https://api.example.com';
  assert.equal(redact(envRef).text, envRef);
  assert.equal(redactSecrets(envRef).text, envRef);

  const userOnly = 'curl -U proxyuser https://api.example.com';
  assert.equal(redact(userOnly).text, userOnly);
  assert.equal(redactSecrets(userOnly).text, userOnly);

  const wgetAgent = 'wget -U "Mozilla/5.0 (X11; Linux)" https://example.com';
  assert.equal(redact(wgetAgent).text, wgetAgent);
  assert.equal(redactSecrets(wgetAgent).text, wgetAgent);
});
