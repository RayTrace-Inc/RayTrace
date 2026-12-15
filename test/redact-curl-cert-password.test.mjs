import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks curl -E, --cert, and --proxy-cert key passphrases in proxy and report', () => {
  const shortFlag = 'curl -E client.pem:MyCertPass123 https://example.com';
  assert.equal(redact(shortFlag).text, 'curl -E client.pem:[REDACTED:authorization] https://example.com');
  assert.equal(redactSecrets(shortFlag).text, 'curl -E client.pem:[REDACTED] https://example.com');

  const certFlag = 'curl --cert=client.pem:MyCertPass123 https://example.com';
  assert.equal(redact(certFlag).text, 'curl --cert=client.pem:[REDACTED:authorization] https://example.com');
  assert.equal(redactSecrets(certFlag).text, 'curl --cert=client.pem:[REDACTED] https://example.com');

  const proxyCert = 'curl --proxy-cert proxy.pem:ProxyCertPass123 https://example.com';
  assert.equal(redact(proxyCert).text, 'curl --proxy-cert proxy.pem:[REDACTED:authorization] https://example.com');
  assert.equal(redactSecrets(proxyCert).text, 'curl --proxy-cert proxy.pem:[REDACTED] https://example.com');

  const winBackslash = 'curl --cert "C:\\certs\\c.pem:S3cretPassw0rd" https://x.test';
  assert.equal(redact(winBackslash).text, 'curl --cert "C:\\certs\\c.pem:[REDACTED:authorization]" https://x.test');
  assert.equal(redactSecrets(winBackslash).text, 'curl --cert "C:\\certs\\c.pem:[REDACTED]" https://x.test');
});

test('redact preserves cert paths without passphrases, Windows drive colons, and env refs', () => {
  const plain = 'curl -E client.pem --cert $CLIENT_CERT:$CERT_PASS https://example.com';
  assert.equal(redact(plain).text, plain);
  assert.equal(redactSecrets(plain).text, plain);

  const winPath = 'curl --cert C:/certs/client.pem --proxy-cert "C:\\certs\\c.pem" https://example.com';
  assert.equal(redact(winPath).text, winPath);
  assert.equal(redactSecrets(winPath).text, winPath);
});

test('redact preserves -E on piped or chained grep and sed commands after curl', () => {
  const cases = [
    'curl -s https://x.test | grep -E "status:healthy"',
    "curl -s https://x.test/v | sed -E 's/version:([0-9.]+)/\\1/'",
    'curl -sI https://x.test && grep -E "^Content-Type:json" h.txt',
  ];
  for (const cmd of cases) {
    assert.equal(redact(cmd).text, cmd);
    assert.equal(redactSecrets(cmd).text, cmd);
  }
});

test('redact masks curl cert passphrases inside subshells and bash -c wrappers', () => {
  const cases = [
    [
      'RESP=$(curl -E client.pem:S3cretPassw0rd https://x.test)',
      'RESP=$(curl -E client.pem:[REDACTED:authorization] https://x.test)',
      'RESP=$(curl -E client.pem:[REDACTED] https://x.test)',
    ],
    [
      '(curl --cert client.pem:S3cretPassw0rd https://x.test)',
      '(curl --cert client.pem:[REDACTED:authorization] https://x.test)',
      '(curl --cert client.pem:[REDACTED] https://x.test)',
    ],
    [
      "bash -c 'curl -E client.pem:S3cretPassw0rd https://x.test'",
      "bash -c 'curl -E client.pem:[REDACTED:authorization] https://x.test'",
      "bash -c 'curl -E client.pem:[REDACTED] https://x.test'",
    ],
  ];
  for (const [input, proxyExpected, reportExpected] of cases) {
    assert.equal(redact(input).text, proxyExpected);
    assert.equal(redactSecrets(input).text, reportExpected);
  }
});
