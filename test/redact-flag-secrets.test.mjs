// Tests for the one table-driven scanner behind #459 and #460: short flags
// that mean a password for the program that owns them, and the value of a
// `Cookie:` header. A flag is masked only for its own program and only inside
// its own command; everything else must stay readable.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRedactor, redactValue, redactionSettings } from '../proxy/redact.mjs';

const options = redactionSettings({}).options;
const redact = (text) => redactValue({ command: text }, options).value.command;

test('a password behind a flag is masked for the program that means it', () => {
  const masked = [
    'docker login -u me -p S3cretPassword',
    'podman login -p S3cretPassword registry.example',
    'mysql -u root -pS3cretPassword db',
    'mysqldump -pS3cretPassword db',
    'sshpass -pS3cretPassword ssh host',
    'sqlcmd -S srv -U sa -P Str0ngPassw0rd',
    'redis-cli -a Sup3rSecret123 PING',
    'redis-cli --pass Sup3rSecret123 PING',
    'redis-cli -a=S3cretPassword',
    'az --account-key AbCdEf1234567890XyZ',
    'openssl rsa -pass pass:Op3nSslPass -in k.pem',
    '/usr/bin/redis-cli -a Sup3rSecret123 PING',
  ];
  for (const text of masked) {
    assert.match(redact(text), /\[REDACTED:secret\]/u, text);
    assert.doesNotMatch(redact(text), /S3cretPassword|S3cretP|Str0ngPassw0rd|Sup3rSecret123|AbCdEf1234567890XyZ|Op3nSslPass/u, text);
  }
});

test('a JSON tool call is masked, not skipped', () => {
  // The #454 gap: the program sat behind `{"command":"`, so nothing matched.
  const payload = { command: 'docker login -u me -p S3cretPassword' };
  assert.match(redactValue(payload, options).value.command, /\[REDACTED:secret\]/u);
  assert.match(redact('{"command":"redis-cli -a Sup3rSecret123 PING"}'), /\[REDACTED:secret\]/u);
  assert.match(redact('{"command":"az --account-key AbCdEf1234567890XyZ"}'), /\[REDACTED:secret\]/u);
  // An escaped-quote wrapper reads the same way.
  assert.match(redact('{\\"command\\":\\"mysql -u root -pS3cretPassword db\\"}'), /\[REDACTED:secret\]/u);
});

test('a flag is scoped to its own command, so a later command stays readable', () => {
  // `docker` and `login` appear earlier on the line, but `-p` here is mkdir's
  // parents flag and names a directory, not a password.
  assert.equal(redact('docker login -u me -p $PW && mkdir -p build/output'), 'docker login -u me -p $PW && mkdir -p build/output');
  assert.equal(redact('redis-cli ping; ls -a somefile'), 'redis-cli ping; ls -a somefile');
  assert.equal(redact('docker login -u me -p $PW || mkdir -p build/output'), 'docker login -u me -p $PW || mkdir -p build/output');
  assert.equal(redact('redis-cli -a Sup3rSecret123 PING | grep -a PONG'), 'redis-cli -a [REDACTED:secret] PING | grep -a PONG');
});

test('a Cookie header is masked up to its closing quote', () => {
  const masked = [
    'curl -H "Cookie: a=1; session=abcdef123456" https://example.test',
    "curl -H 'Cookie: session=abcdef123456; theme=dark' https://example.test",
    'curl --header "cookie: session=abcdef123456" https://example.test',
  ];
  for (const text of masked) {
    assert.doesNotMatch(redact(text), /abcdef123456/u, text);
    assert.match(redact(text), /\[REDACTED:secret\]/u, text);
  }
  // The closing quote survives, so the command still parses.
  assert.equal(redact('curl -H "Cookie: session=abcdef123456" https://x.test'),
    'curl -H "Cookie: [REDACTED:secret]" https://x.test');
});

test('the flags of other programs and other arguments stay readable', () => {
  const readable = [
    // `-u` names a user and a group, not a password.
    'docker run -u 1000:1000 alpine ls',
    'docker exec -u root:root app sh',
    // `-p` is a published port for `docker run`, and a port for mysql.
    'docker run -p 8080:80 nginx',
    'mysql -u root -p 3306 db',
    // `-a` is not a secret for anything but redis-cli.
    'ls -a somefile',
    'grep -a pattern file',
    // A reference is not the secret.
    'docker login -u me -p $DOCKER_PASSWORD',
    'redis-cli -a ${REDIS_PASS} PING',
  ];
  for (const text of readable) assert.equal(redact(text), text, text);
});

test('gh auth login --with-token reads a file, so it has no value to mask', () => {
  // The unreachable rule the reviewer flagged is gone: the token comes from
  // stdin, and the path after `<` is not a secret.
  const text = 'gh auth login --with-token < /tmp/token.txt';
  assert.equal(redact(text), text);
});

test('masking is counted once per secret', () => {
  const { count } = createRedactor(options).redact('docker login -p S3cretPassword && redis-cli -a Sup3rSecret123');
  assert.equal(count, 2);
});

test('a very long one-line payload is scanned once, not once per flag', () => {
  // The review's case: a minified JSON log or a pasted 1 MB line, with many
  // `-p`/`-a` occurrences and a control word for the table to reset on. The
  // scanner must stay one pass over the text, so this finishes in well under a
  // second; re-splitting the line per flag took minutes.
  const payload = `docker ${'login -p S3cretPassword x && mkdir -p b ; '.repeat(25_000)}`;
  assert.ok(payload.length > 1_000_000, `payload is ${payload.length} bytes`);
  const started = process.hrtime.bigint();
  const out = redact(payload);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(ms < 1000, `took ${ms.toFixed(0)}ms`);
  // The real password is still masked, and the port-like `-p b` stays readable.
  assert.match(out, /-p \[REDACTED:secret\]/u);
  assert.ok(out.includes('mkdir -p b'), 'a later command keeps its own -p');
});
