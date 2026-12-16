// `redactValue` must preserve flag-preceded redaction in `argv` arrays even
// when the secret or another array element contains spaces.

import test from 'node:test';
import assert from 'node:assert/strict';

import { redactValue } from './redact.mjs';

test('redactValue masks flag-preceded secrets with spaces in argv arrays', () => {
  const docker = redactValue(['docker', 'login', '-u', 'user', '-p', 'my secret password']);
  assert.deepEqual(docker.value, ['docker', 'login', '-u', 'user', '-p', '[REDACTED:secret]']);
  assert.equal(docker.count, 1);

  const token = redactValue(['mytool', '--token', 'my secret token']);
  assert.deepEqual(token.value, ['mytool', '--token', '[REDACTED:secret]']);
  assert.equal(token.count, 1);
});

test('redactValue masks flag-preceded secrets when another argv element has spaces', () => {
  const curl = redactValue(['curl', '-u', 'admin:s3cr3t', '-H', 'User-Agent: My App 1.0', 'https://example.com']);
  assert.deepEqual(curl.value, ['curl', '-u', 'admin:[REDACTED:authorization]', '-H', 'User-Agent: My App 1.0', 'https://example.com']);
  assert.equal(curl.count, 1);

  const note = redactValue(['mytool', '--api-key', 's3cr3tK3y99', '--note', 'hello world']);
  assert.deepEqual(note.value, ['mytool', '--api-key', '[REDACTED:secret]', '--note', 'hello world']);
  assert.equal(note.count, 1);

  const multiline = redactValue(['curl', '-u', 'a:s3cr3t99', '-d', '{\n"a":1}']);
  assert.deepEqual(multiline.value, ['curl', '-u', 'a:[REDACTED:authorization]', '-d', '{\n"a":1}']);
  assert.equal(multiline.count, 1);

  const loneQuote = redactValue(['curl', '-d', '"', '-u', 'a:pw9xQ2', 'http://x']);
  assert.deepEqual(loneQuote.value, ['curl', '-d', '"', '-u', 'a:[REDACTED:authorization]', 'http://x']);
  assert.equal(loneQuote.count, 1);

  const inchQuote = redactValue(['docker', 'login', '--label', '5"', '-p', 'S3cretPass99']);
  assert.deepEqual(inchQuote.value, ['docker', 'login', '--label', '5"', '-p', '[REDACTED:secret]']);
  assert.equal(inchQuote.count, 1);
});
