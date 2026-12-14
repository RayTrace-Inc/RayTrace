import assert from 'node:assert/strict';
import test from 'node:test';

import { createRedactor } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

const { redact, redactValue } = createRedactor();
const SECRET = 'Tr0ub4dor3x';
const PHRASE = 'correct horse battery';

test('JSON-escaped double quotes around secrets mask cleanly and preserve valid JSON in both redactors', () => {
  const commands = [
    `docker login ghcr.io -u bot -p "${SECRET}"`,
    `helm registry login ghcr.io -u bot -p "${SECRET}"`,
    `sshpass -p "${SECRET}" ssh host`,
    `gh secret set API_KEY --body "${SECRET}"`,
    `gpg --batch --passphrase "${PHRASE}" -c secret.txt`,
    `ssh-keygen -t ed25519 -N "${PHRASE}"`,
    `redis-cli -h localhost -a "${SECRET}"`,
    `aws secretsmanager create-secret --name prod/db --secret-string "${SECRET}"`,
    `az keyvault secret set --vault-name v --name k --value "${SECRET}"`,
    `curl -u "deploy:${SECRET}" https://api.internal/deploy`,
    `curl -b "theme=dark; session=${SECRET}" https://api.internal`,
  ];

  for (const command of commands) {
    const serialized = JSON.stringify({ command });

    const proxyRes = redactValue({ arguments: serialized });
    const parsedProxy = JSON.parse(proxyRes.value.arguments);
    assert.equal(parsedProxy.command.includes(SECRET), false, `proxy leaked: ${command}`);
    assert.equal(parsedProxy.command.includes(PHRASE), false, `proxy leaked phrase: ${command}`);

    const reportRes = redactSecrets(serialized);
    const parsedReport = JSON.parse(reportRes.text);
    assert.equal(parsedReport.command.includes(SECRET), false, `report leaked: ${command}`);
    assert.equal(parsedReport.command.includes(PHRASE), false, `report leaked phrase: ${command}`);
  }
});

test('JSON-escaped shell references stay readable', () => {
  const serialized = JSON.stringify({ command: 'gpg --batch --passphrase "$GPG_PASS" -c secret.txt' });
  assert.equal(redact(serialized).text, serialized);
  assert.equal(redactSecrets(serialized).text, serialized);
});

test('Windows domain user with backslash in http -a and ab -A still masks password', () => {
  const cmd = 'http -a CORP\\\\jsmith:Zq8Lm2Nx4Rt6 https://intra.example.com/api';
  assert.equal(redactSecrets(cmd).text, 'http -a CORP\\\\jsmith:[REDACTED] https://intra.example.com/api');
  assert.equal(redact(cmd).text.includes('Zq8Lm2Nx4Rt6'), false);
});
