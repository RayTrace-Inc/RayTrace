import assert from 'node:assert/strict';
import test from 'node:test';

import { createRedactor } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

const { redact } = createRedactor();
const SECRET = 'Tr0ub4dor3x';

test('multi-line shell continuations mask secrets in both proxy redact and report redactSecrets', () => {
  const cases = [
    `curl \\\n  -u deploy:${SECRET} \\\n  https://api.internal/deploy`,
    `helm registry login ghcr.io \\\n  -u bot \\\n  -p ${SECRET}`,
    `gh secret set PROD_KEY \\\n  --body ${SECRET}`,
    `redis-cli -h localhost \\\n  -a ${SECRET}`,
    `npm config set \\\n  //registry.npmjs.org/:_authToken ${SECRET}`,
    `gpg --batch \\\n  --passphrase ${SECRET} -c file`,
    `cli --api-key \\\n  ${SECRET}123456`,
    `echo ${SECRET} \\\n  | docker login --password-stdin`,
  ];

  for (const command of cases) {
    const proxyRes = redact(command);
    assert.equal(proxyRes.text.includes(SECRET), false, `proxy leaked:\n${command}`);
    assert.ok(proxyRes.text.includes('\\\n'), `proxy dropped continuation:\n${proxyRes.text}`);

    const reportRes = redactSecrets(command);
    assert.equal(reportRes.text.includes(SECRET), false, `report leaked:\n${command}`);
    assert.ok(reportRes.text.includes('\\\n'), `report dropped continuation:\n${reportRes.text}`);
  }
});

test('CRLF shell continuations and non-secret multi-line commands behave identically', () => {
  const crlf = `curl \\\r\n  -u deploy:${SECRET} \\\r\n  https://api.internal/deploy`;
  assert.equal(redact(crlf).text.includes(SECRET), false);
  assert.ok(redact(crlf).text.includes('\\\r\n'));
  assert.equal(redactSecrets(crlf).text.includes(SECRET), false);

  const safe = 'git status \\\n  --short';
  assert.equal(redact(safe).text, safe);
  assert.equal(redactSecrets(safe).text, safe);
});
