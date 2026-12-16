import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

// Fake values, built from parts so nothing here looks like a real secret (#723).
const S = 'Zx9Qw7Er5Ty3' + 'Ui1Op8As';
const b64 = (text) => Buffer.from(text).toString('base64');
const reportText = (out) => (typeof out === 'string' ? out : out.text);

const FILES = [
  ['.netrc', `machine api.github.com login octo password ${S}`, 'machine api.github.com login octo password [REDACTED]'],
  ['.netrc default', `default login octo password ${S}`, 'default login octo password [REDACTED]'],
  ['.netrc over lines', `machine ghcr.io\n  login octo\n  password ${S}\n`, 'machine ghcr.io\n  login octo\n  password [REDACTED]\n'],
  ['.netrc, password before login', `machine ghcr.io password ${S} login octo`, 'machine ghcr.io password [REDACTED] login octo'],
  ['docker config.json', `{"auths":{"ghcr.io":{"auth":"${b64(`octo:${S}`)}"}}}`, '{"auths":{"ghcr.io":{"auth":"[REDACTED]"}}}'],
  ['Maven settings.xml', `<server><id>repo</id><username>ci</username><password>${S}</password></server>`, '<server><id>repo</id><username>ci</username><password>[REDACTED]</password></server>'],
  ['NuGet.config', `<ClearTextPassword>${S}</ClearTextPassword>`, '<ClearTextPassword>[REDACTED]</ClearTextPassword>'],
  ['Rails secret_key_base', `SECRET_KEY_BASE=${S}`, 'SECRET_KEY_BASE=[REDACTED]'],
];

test('the report masks the credential files the trace redactor masks', () => {
  for (const [name, input, expected] of FILES) {
    assert.ok(!redact(input).text.includes(S), `${name}: the trace redactor masks it`);
    assert.equal(reportText(redactSecrets(input)), expected, name);
  }
});

test('lookalikes stay readable in the report', () => {
  for (const text of [
    'the default password is set by the installer',
    'machine learning login password reset flow',
    '{"auth":"bearer"}',
    `{"auth":"${b64('no-colon-here')}"}`,
    '<password>${env.REPO_PASSWORD}</password>',
    'machine ghcr.io login octo password $NETRC_PASSWORD',
  ]) assert.equal(reportText(redactSecrets(text)), text, text);
});

test('the report masks .pgpass passwords and preserves readable fields', () => {
  const cases = [
    [`db.internal:5432:app:admin:${S}`, 'db.internal:5432:app:admin:[REDACTED]'],
    [`*:*:*:admin:${S}`, '*:*:*:admin:[REDACTED]'],
    [`localhost:*:*:postgres:${S}`, 'localhost:*:*:postgres:[REDACTED]'],
  ];

  for (const [input, expected] of cases) {
    assert.ok(!redact(input).text.includes(S), 'the trace redactor masks it');
    assert.equal(reportText(redactSecrets(input)), expected);
  }
});

test('the report masks multiple .pgpass entries', () => {
  const input = [
    `db.internal:5432:app:admin:${S}`,
    'ordinary output',
    `localhost:*:*:postgres:${S}`,
  ].join('\n');

  const expected = [
    'db.internal:5432:app:admin:[REDACTED]',
    'ordinary output',
    'localhost:*:*:postgres:[REDACTED]',
  ].join('\n');

  assert.equal(reportText(redactSecrets(input)), expected);
});

test('ordinary colon-separated text is not treated as .pgpass', () => {
  for (const input of [
    'a:b:c:d:e',
    '12:34:56:78:90',
    '/etc/passwd:root:x:0:0',
    'db.internal:not-a-port:app:admin:ordinary-text',
  ]) {
    assert.equal(reportText(redactSecrets(input)), input);
  }
});

test('the report masks .pgpass entries with escaped colons and keeps references and markers', () => {
  assert.equal(
    reportText(redactSecrets(String.raw`db\:internal:5432:app:ad\:min:pa\:ss`)),
    String.raw`db\:internal:5432:app:ad\:min:[REDACTED]`,
  );
  for (const input of [
    '*:*:*:*:$PGPASS',
    '*:*:*:*:${PGPASS}',
    'db:5432:app:admin:[REDACTED]',
    'db:5432:app:admin:[REDACTED:pgpass_password]',
  ]) {
    assert.equal(reportText(redactSecrets(input)), input);
  }
});

test('the report leaves .pgpass comment lines with entry-shaped text unchanged', () => {
  const input = `# db.internal:5432:app:admin:${S}`;
  assert.equal(reportText(redactSecrets(input)), input);
});

test('the report masks multiple CRLF-separated .pgpass entries and preserves line endings', () => {
  const input = [
    `db.internal:5432:app:admin:${S}`,
    `localhost:*:*:postgres:${S}`,
  ].join('\r\n');
  const output = reportText(redactSecrets(input));

  assert.ok(!output.includes(S));
  assert.equal(
    output,
    [
      'db.internal:5432:app:admin:[REDACTED]',
      'localhost:*:*:postgres:[REDACTED]',
    ].join('\r\n'),
  );
});

test('the report leaves numeric-only .pgpass hostnames unchanged, with or without leading spaces', () => {
  for (const input of [
    `12:5432:app:admin:${S}`,
    `  12:5432:app:admin:${S}`,
  ]) {
    assert.equal(reportText(redactSecrets(input)), input);
  }
});

test('the report masks .pgpass entries with leading whitespace and a valid hostname', () => {
  assert.equal(
    reportText(redactSecrets(`  db.internal:5432:app:admin:${S}`)),
    '  db.internal:5432:app:admin:[REDACTED]',
  );
});

test('the report leaves indented .pgpass comment lines unchanged', () => {
  const input = `  # db.internal:5432:app:admin:${S}`;
  assert.equal(reportText(redactSecrets(input)), input);
});
