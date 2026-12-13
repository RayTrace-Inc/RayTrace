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
