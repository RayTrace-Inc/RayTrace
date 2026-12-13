import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks Groq, Replicate, Tavily, Tailscale, and Resend tokens in proxy and report', () => {
  const groq = 'echo gsk_' + 'a'.repeat(48);
  assert.equal(redact(groq).text, 'echo [REDACTED:groq_api_key]');
  assert.equal(redactSecrets(groq).text, 'echo [REDACTED]');

  const replicate = 'echo r8_' + 'b'.repeat(37);
  assert.equal(redact(replicate).text, 'echo [REDACTED:replicate_token]');
  assert.equal(redactSecrets(replicate).text, 'echo [REDACTED]');

  const tavily = 'echo tvly-' + 'c'.repeat(32);
  assert.equal(redact(tavily).text, 'echo [REDACTED:tavily_api_key]');
  assert.equal(redactSecrets(tavily).text, 'echo [REDACTED]');

  const tailscale = 'echo tskey-auth-' + 'd'.repeat(24);
  assert.equal(redact(tailscale).text, 'echo [REDACTED:tailscale_key]');
  assert.equal(redactSecrets(tailscale).text, 'echo [REDACTED]');

  const resend = 'echo re_' + 'e'.repeat(8) + '_' + 'f'.repeat(24);
  assert.equal(redact(resend).text, 'echo [REDACTED:resend_api_key]');
  assert.equal(redactSecrets(resend).text, 'echo [REDACTED]');
});

test('redact preserves short identifiers sharing those prefixes', () => {
  const safe = 'echo gsk_short r8_v1 tvly-demo tskey-auth-x re_match';
  assert.equal(redact(safe).text, safe);
  assert.equal(redactSecrets(safe).text, safe);
});
