import test from 'node:test';
import assert from 'node:assert/strict';
import { redactSecrets } from '../src/report.mjs';

test('redactSecrets masks curl basic auth, proxy auth, and cert passphrases on their actual line when preceded by a comment', () => {
  const basic = redactSecrets(
    '# example: curl -u deploy:SuperSecretPass123 https://api.example.com\ncurl -u deploy:SuperSecretPass123 https://api.example.com',
  );
  assert.equal(basic.text.split('\n')[1].includes('SuperSecretPass123'), false);
  assert.equal(basic.text.split('\n')[1], 'curl -u deploy:[REDACTED] https://api.example.com');

  const proxy = redactSecrets(
    '# note: curl -U proxyuser:ProxyPass999 https://api.example.com\ncurl -U proxyuser:ProxyPass999 https://api.example.com',
  );
  assert.equal(proxy.text.split('\n')[1].includes('ProxyPass999'), false);
  assert.equal(proxy.text.split('\n')[1], 'curl -U proxyuser:[REDACTED] https://api.example.com');

  const cert = redactSecrets(
    '# hint: curl -E client.pem:CertSecret777 https://api.example.com\ncurl -E client.pem:CertSecret777 https://api.example.com',
  );
  assert.equal(cert.text.split('\n')[1].includes('CertSecret777'), false);
  assert.equal(cert.text.split('\n')[1], 'curl -E client.pem:[REDACTED] https://api.example.com');
});
