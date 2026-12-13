import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks ngrok authtoken and redis-cli AUTH passwords in proxy and report', () => {
  const ngrokToken = ['2aBcDeFgHiJkLmNoPqRsTuVwXyZ', '3aBcDeFgHiJkLmNoPqRsTuVwXyZ'].join('_');
  const ngrokCmd1 = `ngrok config add-authtoken ${ngrokToken}`;
  assert.equal(redact(ngrokCmd1).text, 'ngrok config add-authtoken [REDACTED:secret]');
  assert.equal(redactSecrets(ngrokCmd1).text, 'ngrok config add-authtoken [REDACTED]');

  const ngrokCmd2 = `ngrok authtoken ${ngrokToken}`;
  assert.equal(redact(ngrokCmd2).text, 'ngrok authtoken [REDACTED:secret]');
  assert.equal(redactSecrets(ngrokCmd2).text, 'ngrok authtoken [REDACTED]');

  const redisAuth = 'redis-cli -h 10.0.0.5 AUTH supersecret123';
  assert.equal(redact(redisAuth).text, 'redis-cli -h 10.0.0.5 AUTH [REDACTED:secret]');
  assert.equal(redactSecrets(redisAuth).text, 'redis-cli -h 10.0.0.5 AUTH [REDACTED]');

  const redisAclAuth = 'redis-cli auth alice supersecret123';
  assert.equal(redact(redisAclAuth).text, 'redis-cli auth alice [REDACTED:secret]');
  assert.equal(redactSecrets(redisAclAuth).text, 'redis-cli auth alice [REDACTED]');
});

test('redact preserves env refs and non-auth redis-cli / ngrok subcommands', () => {
  const ngrokEnv = 'ngrok config add-authtoken $NGROK_AUTHTOKEN';
  assert.equal(redact(ngrokEnv).text, ngrokEnv);
  assert.equal(redactSecrets(ngrokEnv).text, ngrokEnv);

  const redisGet = 'redis-cli -h localhost GET mykey';
  assert.equal(redact(redisGet).text, redisGet);
  assert.equal(redactSecrets(redisGet).text, redisGet);
});

test('redact masks redis-cli AUTH with boolean -c flag and -u <uri> option', () => {
  const clusterAuth = 'redis-cli -c AUTH the-password';
  assert.equal(redact(clusterAuth).text, 'redis-cli -c AUTH [REDACTED:secret]');
  assert.equal(redactSecrets(clusterAuth).text, 'redis-cli -c AUTH [REDACTED]');

  const uriAuth = 'redis-cli -u redis://host:6379 AUTH the-password';
  assert.equal(redact(uriAuth).text, 'redis-cli -u redis://host:6379 AUTH [REDACTED:secret]');
  assert.equal(redactSecrets(uriAuth).text, 'redis-cli -u redis://host:6379 AUTH [REDACTED]');
});
