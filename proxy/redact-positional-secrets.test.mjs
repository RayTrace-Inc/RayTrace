import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from './redact.mjs';

const PW = 'Xk9vQ2mLp7Rt4wZs';
// A legacy npm token is a UUID; the key, not the value's shape, says it is one.
const UUID_TOKEN = '7f3a9c2e-8b1d-4f6a-9e5c-3b9d2a8f1e7c';
const AWS = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYzQ9vR2mL7p';

// Each was stored in full before this change.
const LEAKS = [
  ['npm _authToken (legacy UUID token)', `npm config set //registry.npmjs.org/:_authToken ${UUID_TOKEN}`, UUID_TOKEN],
  ['npm _authToken, custom registry', `npm config set //npm.corp.example/:_authToken ${PW}`, PW],
  ['npm set _auth', `npm set //npm.corp.example/:_auth ${PW}`, PW],
  ['npm _password with --location', `npm config set --location=project //npm.corp.example/:_password ${PW}`, PW],
  ['pnpm config set', `pnpm config set //npm.corp.example/:_authToken ${PW}`, PW],
  ['yarn npmAuthToken', `yarn config set npmAuthToken ${PW}`, PW],
  ['aws secret access key', `aws configure set aws_secret_access_key ${AWS}`, AWS],
  ['aws session token, profile key', `aws configure set profile.ci.aws_session_token ${PW} --profile ci`, PW],
  ['git config github.token', `git config --global github.token ${PW}`, PW],
  ['git config set hub.oauthtoken', `git config set --global hub.oauthtoken ${PW}`, PW],
  ['git config --file path key value', `git config --file .git/config sendemail.smtpPass ${PW}`, PW],
  ['rclone config create', `rclone config create backup s3 provider AWS access_key_id AKIAEXAMPLE secret_access_key ${AWS}`, AWS],
  ['rclone config update pass', `rclone config update nas pass ${PW}`, PW],
  ['htpasswd -b', `htpasswd -b /etc/nginx/.htpasswd admin ${PW}`, PW],
  ['htpasswd -bc with -C cost', `htpasswd -bcB -C 12 /etc/nginx/.htpasswd admin ${PW}`, PW],
  ['htpasswd -nb', `htpasswd -nb admin ${PW}`, PW],
  ['after another command', `cd app && npm config set //npm.corp.example/:_authToken ${PW}`, PW],
  ['JSON-wrapped', JSON.stringify({ cmd: `aws configure set aws_secret_access_key ${AWS}` }), AWS],
];

for (const [name, input, secret] of LEAKS) {
  test(`masks the value: ${name}`, () => {
    const out = redact(input).text;
    assert.ok(!out.includes(secret), out);
    assert.match(out, /\[REDACTED:secret\]/);
  });
}

test('keeps the key, the user and the rest of the command', () => {
  assert.equal(redact(`npm config set //npm.corp.example/:_authToken ${PW}`).text,
    'npm config set //npm.corp.example/:_authToken [REDACTED:secret]');
  assert.equal(redact(`htpasswd -b /etc/nginx/.htpasswd admin ${PW}`).text,
    'htpasswd -b /etc/nginx/.htpasswd admin [REDACTED:secret]');
  assert.equal(redact(`rclone config create backup s3 provider AWS access_key_id AKIAEXAMPLE secret_access_key ${AWS} region eu-west-1`).text,
    'rclone config create backup s3 provider AWS access_key_id AKIAEXAMPLE secret_access_key [REDACTED:secret] region eu-west-1');
  assert.equal(redact(`aws configure set aws_secret_access_key ${AWS} && aws s3 ls`).text,
    'aws configure set aws_secret_access_key [REDACTED:secret] && aws s3 ls');
});

// Same programs, same shapes, nothing secret: must come back unchanged.
const READABLE = [
  'npm config set registry https://npm.corp.example/',
  'npm config set //npm.corp.example/:_authToken ${NPM_TOKEN}',
  'npm config set //npm.corp.example/:_authToken $NPM_TOKEN',
  'npm config get //npm.corp.example/:_authToken',
  'npm config set save-exact true',
  'yarn config set npmRegistryServer https://npm.corp.example',
  'aws configure set region eu-west-1',
  'aws configure set output json --profile ci',
  'aws configure get aws_secret_access_key',
  'git config --global user.name "Ada Lovelace"',
  'git config --global user.email ada@example.com',
  'git config --global core.autocrlf input',
  'git config --get github.token',
  'git config --global credential.helper store',
  'git commit -m "set the github.token in config"',
  'rclone config create backup s3 provider AWS env_auth true',
  'rclone copy src backup:bucket',
  'htpasswd -c /etc/nginx/.htpasswd admin',
  'htpasswd -v /etc/nginx/.htpasswd admin',
  'htpasswd -b /etc/nginx/.htpasswd admin $ADMIN_PASSWORD',
  'echo npm is fine; git config core.editor vim',
];

for (const input of READABLE) {
  test(`leaves alone: ${input}`, () => {
    assert.equal(redact(input).text, input);
  });
}

test('masking is idempotent and counted once', () => {
  for (const [, input] of LEAKS) {
    const once = redact(input);
    assert.equal(redact(once.text).text, once.text);
    assert.equal(redact(once.text).count, 0);
  }
});

test('a long line without separators stays fast', () => {
  const line = 'git config ' + 'a.b '.repeat(60000);
  const started = process.hrtime.bigint();
  assert.equal(redact(line).text, line);
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 2000);
});
