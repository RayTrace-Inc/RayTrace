// A compound credential flag: `--db-password`, `--master-user-password`,
// `--admin-password`, `--service-token`, `--bearer-token`,
// `--secret-access-key`, `--webhook-secret`.
//
// `FLAG_SECRET` in src/report.mjs matched only the flag name itself, so the
// prefix a real CLI puts in front of it (`--db-`, `--master-user-`) broke the
// match, and the password reached the pull-request comment `raytrace report`
// posts readable. The proxy inside the sandbox already masks these through its
// assignment rule, so only the report text was affected.
//
// The same shape sits in a custom header: `X-Webhook-Secret`,
// `X-Service-Token`, `X-Session-Key`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

const SECRET = 'aB3dE5fG7hJ9kLmN2pQ4rS6tU8vWxYz';
const both = (command) => [redact(command).text, redactSecrets(command).text];

test('a compound credential flag is masked in both redactors', () => {
  for (const command of [
    `aws rds create-db-instance --db-password ${SECRET}`,
    `mongod --master-user-password ${SECRET}`,
    `app --admin-password ${SECRET}`,
    `svc --service-token ${SECRET}`,
    `api --bearer-token ${SECRET}`,
    `aws s3 --secret-access-key ${SECRET}`,
    `hook --webhook-secret ${SECRET}`,
  ]) {
    for (const text of both(command)) assert.equal(text.includes(SECRET), false, `kept it: ${command} -> ${text}`);
  }
});

test('the same names as a plain assignment, without a flag, stay readable when they are a reference', () => {
  // A `$VAR`, a path, a bare `--`, and a flag whose name merely contains a word
  // (`--max-password-age`) are not the secret.
  for (const command of [
    '--db-password $DB_PASSWORD',
    '--webhook-secret ./secret.txt',
    'tool --password-stdin',
    'tool --password-stdin ' + SECRET,
    'tool --max-password-age 90',
    'pg_dump --no-password production_db',
    'psql --no-password analytics -c "select 1"',
    'kubectl --tls-secret my-tls-cert',
  ]) {
    for (const text of both(command)) assert.equal(text, command, `masked a non-secret: ${command} -> ${text}`);
  }
});

test('a custom header whose name ends in a credential word is masked', () => {
  for (const command of [
    `curl -H "X-Custom-Key: ${SECRET}" https://x.test`,
    `curl -H "X-Auth-Token: ${SECRET}" https://x.test`,
    `curl -H "X-Webhook-Secret: ${SECRET}" https://x.test`,
    `X-Service-Key: ${SECRET}`,
  ]) {
    for (const text of both(command)) assert.equal(text.includes(SECRET), false, `kept it: ${command} -> ${text}`);
  }
  // `X-Request-Key: abc` is not a credential; `x-api-key` keeps its own rule.
  for (const command of [
    'X-Request-Key: abc',
    'X-Idempotency-Key: order-retry-1',
    'X-Cache-Key: users-list-page',
    'curl -H "X-Custom-Key: $MY_KEY" https://x.test',
  ]) {
    for (const text of both(command)) assert.equal(text, command, `masked a non-secret: ${command} -> ${text}`);
  }
});
