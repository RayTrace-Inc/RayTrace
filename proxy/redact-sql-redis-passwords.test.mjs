// SQL password clauses and `redis-cli CONFIG SET requirepass|masterauth`
// were left unmasked by both `redact` and `redactSecrets`.

import test from 'node:test';
import assert from 'node:assert/strict';

import { redact } from './redact.mjs';
import { redactSecrets } from '../src/report.mjs';

const SECRET = 'Sup3rSecret99';
const both = (command) => [redact(command).text, redactSecrets(command).text];

test('SQL password clauses and redis-cli CONFIG SET requirepass/masterauth are masked in proxy and report', () => {
  for (const command of [
    `psql -c "ALTER USER app WITH PASSWORD '${SECRET}'"`,
    `psql -c "CREATE ROLE app PASSWORD '${SECRET}'"`,
    `mysql -e "CREATE USER 'a'@'%' IDENTIFIED BY '${SECRET}'"`,
    `mysql -e "SET PASSWORD FOR 'a'@'%' = PASSWORD('${SECRET}')"`,
    `redis-cli CONFIG SET requirepass ${SECRET}`,
    `redis-cli -h 127.0.0.1 CONFIG SET masterauth ${SECRET}`,
  ]) {
    for (const text of both(command)) {
      assert.equal(text.includes(SECRET), false, `kept secret: ${command} -> ${text}`);
      assert.match(text, /\[REDACTED/, `missing marker: ${command} -> ${text}`);
    }
  }
});

test('SQL variable references, non-secret redis config, and prose/code stay readable', () => {
  for (const command of [
    'psql -c "ALTER USER app WITH PASSWORD \'$DB_PASS\'"',
    'redis-cli CONFIG SET maxmemory 256mb',
    'echo "the password is secret and must not be shared"',
    "Input::password('password')",
    "z.string().password('Must be 8 characters')",
    "page.locator(password('#login-pass'))",
    "Each row is identified by 'customer_id'.",
    "grep -rn \"identified by 'request-id'\" docs",
  ]) {
    for (const text of both(command)) {
      assert.equal(text, command, `masked readable input: ${command} -> ${text}`);
    }
  }
});
