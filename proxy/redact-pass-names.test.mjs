import test from 'node:test';
import assert from 'node:assert/strict';
import { createRedactor } from './redact.mjs';

// Fake values. `SECRET_ENV_KEY` already treats these names as secret when it
// reads ./.env; traces of any other .env, `printenv` or compose file used to
// keep them in plain text.
const S = 'Qm7vT2pLx9Wz4Rk8Nf3';
const redact = (text) => createRedactor({}).redact(text);

const LEAKS = [
  `SMTP_PASS=${S}`,
  `export DB_PASS="${S}"`,
  `services:\n  app:\n    environment:\n      MAIL_PASS: ${S}`,
  `{"smtp_pass": "${S}"}`,
  `$ printenv | grep REDIS\nREDIS_HOST=cache\nREDIS_PASS=${S}`,
  `DB_PW=${S}`,
  `KEYSTORE_PASSPHRASE=${S}`,
  `PASSPHRASE=${S}`,
  `ENCRYPTION_KEY=${S}`,
  `SIGNING_KEY=${S}`,
  `MASTER_KEY=${S}`,
  `JWT_KEY=${S}`,
  `HMAC_KEY=${S}`,
  `sshpass -p ${S} ssh deploy@host`,
  `sshpass -p${S} ssh deploy@host`,
];

for (const text of LEAKS) {
  test(`masks ${JSON.stringify(text.split('\n').at(-1).slice(0, 40))}`, () => {
    const { text: out, counts } = redact(text);
    assert.ok(!out.includes(S), out);
    assert.equal(counts.secret, 1, out);
  });
}

test('the name and the rest of the line stay readable', () => {
  assert.equal(redact(`SMTP_PASS=${S}`).text, 'SMTP_PASS=[REDACTED:secret]');
  assert.equal(redact(`REDIS_HOST=cache\nREDIS_PASS=${S}`).text, 'REDIS_HOST=cache\nREDIS_PASS=[REDACTED:secret]');
  assert.equal(redact(`sshpass -p ${S} ssh deploy@host`).text, 'sshpass -p [REDACTED:secret] ssh deploy@host');
});

const READABLE = [
  `BYPASS=${S}`, // pass inside a word is not a password name
  'PASS_RATE=0.95',
  'pass_through: enabled-for-all',
  'TEST_PASS_COUNT=12',
  'COMPASS_URL=https://compass.example.com',
  'PRIMARY_KEY=user_id',
  'CACHE_KEY=users:list:v2',
  'DB_PASS=changeme', // placeholders stay readable, as for `password: changeme`
  'DB_PASS=${DB_PASS}',
  'sshpass -p $SSHPASS ssh host',
  'sshpass -f ~/.ssh/pw ssh host',
  'mysql -p 3306', // spaced -p is still a port for mysql
];

for (const text of READABLE) {
  test(`keeps ${JSON.stringify(text)} readable`, () => {
    assert.equal(redact(text).text, text);
  });
}

test('redacting twice changes nothing', () => {
  for (const text of LEAKS) {
    const once = redact(text).text;
    assert.equal(redact(once).text, once);
  }
});
