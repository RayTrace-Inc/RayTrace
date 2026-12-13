import assert from 'node:assert/strict';
import test from 'node:test';

import { createRedactor } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

const { redact } = createRedactor();
const PHRASE = 'correct horse battery';
const TOKEN_SPACED = 'my secret bearer token';

test('single-quoted and double-quoted secrets with spaces are masked whole in both redactors', () => {
  const cases = [
    `PGPASSWORD='${PHRASE}' psql -h db -U postgres`,
    `PGPASSWORD="${PHRASE}" psql -h db -U postgres`,
    `API_KEY='S3cr3tK3y token value 123' node app.js`,
    `docker login -p '${PHRASE}' -u alice`,
    `mysql -u root -p'${PHRASE}'`,
    `tool --password '${PHRASE}'`,
    `tool --token "${TOKEN_SPACED}"`,
  ];

  for (const command of cases) {
    const proxyRes = redact(command);
    assert.equal(proxyRes.text.includes('horse'), false, `proxy leaked:\n${command}\n-> ${proxyRes.text}`);
    assert.equal(proxyRes.text.includes('token value'), false, `proxy leaked tail:\n${command}\n-> ${proxyRes.text}`);
    assert.equal(proxyRes.text.includes('bearer token'), false, `proxy leaked token:\n${command}\n-> ${proxyRes.text}`);

    const reportRes = redactSecrets(command);
    assert.equal(reportRes.text.includes('horse'), false, `report leaked:\n${command}\n-> ${reportRes.text}`);
    assert.equal(reportRes.text.includes('token value'), false, `report leaked tail:\n${command}\n-> ${reportRes.text}`);
    assert.equal(reportRes.text.includes('bearer token'), false, `report leaked token:\n${command}\n-> ${reportRes.text}`);
  }
});

test('quoted references and ordinary settings stay readable', () => {
  for (const safe of [
    'tool --password "$DB_PASS" --user admin',
    'PGPASSWORD="$PGPASSWORD" psql -h db',
    'API_KEY="your-token-here-please"',
  ]) {
    assert.equal(redact(safe).text, safe);
    assert.equal(redactSecrets(safe).text, safe);
  }
});
