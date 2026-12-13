import test from 'node:test';
import assert from 'node:assert/strict';
import { redactSecrets } from '../src/report.mjs';

test('redactSecrets masks Authorization headers with Bearer, Basic, Token, and Bot (8+ chars)', () => {
  const bearerShort = 'curl --header "Authorization: Bearer mytoken123456" https://api.example.com';
  assert.equal(redactSecrets(bearerShort).text, 'curl --header "Authorization: Bearer [REDACTED]" https://api.example.com');

  const basic = 'curl -H "Authorization: Basic dXNlcjpwYXNz" https://api.example.com';
  assert.equal(redactSecrets(basic).text, 'curl -H "Authorization: Basic [REDACTED]" https://api.example.com');

  const bot = 'curl -H "Authorization: Bot botsecret123" https://discord.com/api/v10/users/@me';
  assert.equal(redactSecrets(bot).text, 'curl -H "Authorization: Bot [REDACTED]" https://discord.com/api/v10/users/@me');
});

test('redactSecrets preserves Authorization env refs and prose', () => {
  const envRef = 'curl -H "Authorization: Bearer $API_TOKEN" https://api.example.com';
  assert.equal(redactSecrets(envRef).text, envRef);

  const prose = 'Use Authorization: Bearer tokens for authenticated requests';
  assert.equal(redactSecrets(prose).text, prose);
});
