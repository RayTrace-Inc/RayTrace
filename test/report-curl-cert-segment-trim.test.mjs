import test from 'node:test';
import assert from 'node:assert/strict';

import { redactSecrets } from '../src/report.mjs';

const reportText = (text) => {
  const out = redactSecrets(text);
  return typeof out === 'string' ? out : out.text;
};

test('redactSecrets masks curl -E, --cert, and --proxy-cert passphrases after shell separators', () => {
  for (const cmd of [
    'echo ok && curl -E client.pem:myCertSecret https://example.com',
    'ls; curl --cert client.pem:myCertSecret https://example.com',
    'true | curl --proxy-cert proxy.pem:myProxyCertPass https://example.com',
    'false || /usr/bin/curl -E client.pem:myCertSecret https://example.com',
  ]) {
    const out = reportText(cmd);
    assert.ok(!out.includes('myCertSecret'), `leaked secret in: ${out}`);
    assert.ok(!out.includes('myProxyCertPass'), `leaked proxy cert secret in: ${out}`);
    assert.ok(out.includes('[REDACTED]'), `missing [REDACTED] in: ${out}`);
    assert.ok(out.includes('client.pem') || out.includes('proxy.pem'), `certificate path lost in: ${out}`);
  }
});

test('redactSecrets keeps non-curl -E flags after separators readable', () => {
  const cmd = 'echo ok && grep -E foo:bar file.txt';
  assert.equal(reportText(cmd), cmd);
});
