import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';

// Dummy secrets built from parts, like the other redaction tests.
const PW = 'S3cretPass' + '123';
const AZ = 'AbCdEf' + '1234567890AbCdEf1234567890AbCdEf12==';
const SESSION = 'session=' + 'abcdef1234567890abcdef';

// A named flag whose value is a secret, in a program where that flag means it.
const LEAKS = [
  ['redis-cli -a', `redis-cli -a ${PW} ping`, `redis-cli -a [REDACTED:secret] ping`],
  ['redis-cli --pass', `redis-cli --pass ${PW} ping`, `redis-cli --pass [REDACTED:secret] ping`],
  ['az --account-key', `az storage blob upload --account-key ${AZ} c b`, `az storage blob upload --account-key [REDACTED:secret] c b`],
  ['openssl -pass pass:', `openssl enc -aes-256-cbc -pass pass:${PW} -in a -out b`, `openssl enc -aes-256-cbc -pass pass:[REDACTED:secret] -in a -out b`],
  ['curl Cookie header', `curl -H "Cookie: ${SESSION}" https://x`, `curl -H "Cookie: [REDACTED:secret]" https://x`],
];

for (const [name, command, readable] of LEAKS) {
  test(`masks the secret in: ${name}`, () => {
    const { text } = redact(command);
    assert.ok(text.includes(readable), `expected "${readable}" in: ${text}`);
    assert.ok(!text.includes(PW) && !text.includes(AZ), 'leaked: ' + text);
  });
}

// The flag name without a secret, and a similar flag in another program, stay.
const KEEPS = [
  'gh auth login --with-token < tok.txt',
  'redis-cli ping',
  'az login',
  'openssl enc -in a -out b',
  'curl -H "Accept: application/json" https://x',
  'curl -H "X-Trace: abc" https://x',
];

for (const command of KEEPS) {
  test(`keeps readable: ${command}`, () => {
    const { text } = redact(command);
    assert.equal(text, command, 'changed: ' + text);
  });
}
