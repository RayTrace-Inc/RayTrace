import test from 'node:test';
import assert from 'node:assert/strict';

import { redact } from './redact.mjs';

test('redact masks quoted curl basic-auth, proxy-auth, and cert flags', () => {
  for (const [cmd, secret] of [
    ['curl "-uuser:secretPass123" https://api.example.com', 'secretPass123'],
    ['curl "--user=user:secretPass123" https://api.example.com', 'secretPass123'],
    ["curl '-Uproxy:proxyPass123' -x http://proxy:8080 https://api.example.com", 'proxyPass123'],
    ['curl "-Eclient.pem:myCertSecret" https://api.example.com', 'myCertSecret'],
  ]) {
    const out = redact(cmd).text;
    assert.ok(!out.includes(secret), `leaked secret in: ${out}`);
    assert.ok(out.includes(':[REDACTED:authorization]'), `missing redaction marker in: ${out}`);
  }
});

test('redact keeps non-curl quoted flags readable', () => {
  for (const cmd of [
    'docker run "-u1000:1000" alpine id',
    'grep "-Efoo:bar" file.txt',
  ]) {
    assert.equal(redact(cmd).text, cmd);
  }
});
