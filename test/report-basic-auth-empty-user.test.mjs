import test from 'node:test';
import assert from 'node:assert/strict';

import { redactSecrets } from '../src/report.mjs';

const reportText = (text) => {
  const out = redactSecrets(text);
  return typeof out === 'string' ? out : out.text;
};

test('redactSecrets masks curl basic-auth and proxy-auth passwords when username is empty', () => {
  for (const [cmd, secret] of [
    ['curl -u :mySecretToken123 https://api.example.com', 'mySecretToken123'],
    ['curl --user=:myApiToken123 https://api.example.com', 'myApiToken123'],
    ['curl -U :myProxyPass123 -x http://proxy:8080 https://api.example.com', 'myProxyPass123'],
    ['curl --proxy-user :myProxyToken123 -x http://proxy:8080 https://api.example.com', 'myProxyToken123'],
  ]) {
    const out = reportText(cmd);
    assert.ok(!out.includes(secret), `leaked secret in: ${out}`);
    assert.ok(out.includes(':[REDACTED]'), `missing :[REDACTED] in: ${out}`);
  }
});

test('redactSecrets keeps docker -u and empty-password user flags readable', () => {
  for (const cmd of [
    'docker run -u :1000 alpine id',
    'curl -u alice: https://api.example.com',
  ]) {
    assert.equal(reportText(cmd), cmd);
  }
});
