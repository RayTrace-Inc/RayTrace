// Two credential flags neither redactor knew.
//
//   curl --pass PASS              a client certificate's passphrase
//   aws secretsmanager --secret-string PASS
//
// `curl -E`/`--cert` are the same passphrase with the certificate before a `:`,
// but #769 opened first for those, so they stay out of this PR; `--cert` with a
// Windows drive letter (`C:/certs/client.pem`) has no passphrase at all.
//
// A third, `flyctl deploy -t TOKEN`, turned out to be masked already and is kept
// below only as a regression guard -- see the comment on that case.

import test from 'node:test';
import assert from 'node:assert/strict';

import { redact } from './redact.mjs';
import { redactSecrets } from '../src/report.mjs';

const SECRET = 'Zq8Lm2Nx4Rt6Pw9';
const PASS = 'Tr0ub4dor3x';
const both = (command) => [redact(command).text, redactSecrets(command).text];

test('a quoted passphrase with a space is masked whole', () => {
  // Review case. Without `quoted: true` the rule stopped at the first space:
  // `--pass "correct horse battery"` came out as `--pass "[REDACTED] horse battery"`.
  for (const command of [
    'curl --pass "correct horse battery" https://api.test',
    "curl --pass 'correct horse battery' https://api.test",
  ]) {
    for (const text of both(command)) {
      assert.equal(text.includes('horse battery'), false, `kept the tail: ${command} -> ${text}`);
      assert.match(text, /--pass/, `lost the flag: ${command} -> ${text}`);
    }
  }
});

test('a certificate operand with a drive colon and an aws file reference stay readable', () => {
  // Review cases. `curl --cert C:/certs/client.pem` has no passphrase; the drive
  // colon is not a separator. `aws … --secret-string file://secret.json` names a
  // file, not the secret.
  for (const command of [
    'curl --cert C:/certs/client.pem https://api.test',
    'aws secretsmanager create-secret --secret-string file://secret.json',
    'aws secretsmanager create-secret --secret-binary fileb://secret.bin',
  ]) {
    for (const text of both(command)) assert.equal(text, command, `masked a reference: ${command} -> ${text}`);
  }
});

test('curl --pass masks its operand', () => {
  for (const command of [
    `curl --pass ${SECRET} -E client.pem https://api.test`,
    `curl -E client.pem --pass ${PASS} https://api.test`,
  ]) {
    for (const text of both(command)) {
      assert.equal(text.includes(SECRET) || text.includes(PASS), false, `kept it: ${command} -> ${text}`);
    }
  }
});

test('flyctl and aws --secret-string mask their operands', () => {
  // `flyctl -t` and `--access-token` were already masked, and `fly` -- which is
  // also Concourse's CLI, where `-t` names a target -- is still left alone
  // (test/report-vercel-fly-flag.test.mjs pins both halves). They are here so a
  // future rule that touches either program has to keep them masked.
  for (const command of [
    `flyctl deploy -t ${SECRET} -a myapp`,
    `flyctl deploy --access-token ${SECRET}`,
    `aws secretsmanager update-secret --secret-string ${SECRET}`,
    `aws secretsmanager put-secret-value --secret-string ${SECRET}`,
  ]) {
    for (const text of both(command)) assert.equal(text.includes(SECRET), false, `kept it: ${command} -> ${text}`);
  }
});

test('the same commands are untouched when there is no secret', () => {
  for (const command of [
    'curl -E client.pem https://api.test',
    'fly status',
    'fly -t production set-pipeline -p app -c ci.yml',
    'aws secretsmanager list-secrets',
    'aws secretsmanager describe-secret --secret-id mydb',
  ]) {
    for (const text of both(command)) assert.equal(text, command, `masked a non-secret: ${command} -> ${text}`);
  }
});

test('URL values behind --value and --secret-string stay masked in both redactors', () => {
  for (const command of [
    'az keyvault secret set --vault-name v --name n --value https://hooks.internal.test/t/9f8e7d6c5b4a3928',
    'aws secretsmanager create-secret --name n --secret-string https://api.internal.test/hook/9f8e7d6c5b4a3928',
  ]) {
    for (const text of both(command)) {
      assert.equal(text.includes('9f8e7d6c5b4a3928'), false, `kept URL secret: ${command} -> ${text}`);
    }
  }
});
