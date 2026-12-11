import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from './redact.mjs';

// Credential files and cookie headers an agent reads or prints while it works.
// Each secret sits where the known-format and assignment rules can't see it.
// Dummy values are built from parts so this file holds nothing a scanner flags.
const SECRET = 'Zx9Kq2' + 'Lm8Pw4' + 'Rt7Yv1' + 'Bn6Hc3';
const b64 = (text) => Buffer.from(text).toString('base64');

const LEAKS = [
  ['.netrc on one line', `machine github.com login octocat password ${SECRET}`, 'netrc_password'],
  ['.netrc over several lines', `machine api.heroku.com\n  login me@example.com\n  password ${SECRET}\n`, 'netrc_password'],
  ['.netrc with password before login', `machine example.com password ${SECRET} login deploy`, 'netrc_password'],
  ['.netrc default entry', `default login anonymous password ${SECRET}`, 'netrc_password'],
  ['.netrc as JSON-escaped tool output', `{"output":"machine github.com\\n  login octocat\\n  password ${SECRET}\\n"}`, 'netrc_password'],
  ['docker config.json', `{"auths":{"ghcr.io":{"auth":"${b64(`deploybot:${SECRET}`)}"}}}`, 'docker_auth'],
  ['docker config.json, escaped', `{"output":"{\\"auths\\":{\\"ghcr.io\\":{\\"auth\\":\\"${b64(`deploybot:${SECRET}`)}\\"}}}"}`, 'docker_auth'],
  ['Maven settings.xml', `<server>\n  <id>nexus</id>\n  <username>deploy</username>\n  <password>${SECRET}</password>\n</server>`, 'xml_password'],
  ['NuGet.config', `<add key="ClearTextPassword" value="x" /><ClearTextPassword>${SECRET}</ClearTextPassword>`, 'xml_password'],
  ['kubeconfig client key', `users:\n- name: admin\n  user:\n    client-key-data: ${b64(`-----BEGIN EC PRIVATE KEY-----${SECRET}`)}`, 'private_key'],
  ['Cookie header in curl -v output', `> GET /api HTTP/1.1\n> Host: app.example.com\n> Cookie: sessionid=${SECRET}; theme=dark\n`, 'secret'],
  ['Set-Cookie response header', `HTTP/1.1 200 OK\nSet-Cookie: session=${SECRET}; Path=/; HttpOnly`, 'secret'],
];

for (const [name, text, type] of LEAKS) {
  test(`masks the secret in ${name}`, () => {
    const out = redact(text);
    const encoded = b64(`deploybot:${SECRET}`);
    assert.ok(!out.text.includes(SECRET) && !out.text.includes(encoded), `leaked: ${out.text}`);
    assert.ok(out.text.includes(`[REDACTED:${type}]`), `no ${type} marker: ${out.text}`);
  });
}

test('the readable parts of those files stay readable', () => {
  assert.equal(redact(`machine github.com login octocat password ${SECRET}`).text, 'machine github.com login octocat password [REDACTED:netrc_password]');
  assert.equal(redact(`Set-Cookie: session=${SECRET}; Path=/; HttpOnly`).text, 'Set-Cookie: session=[REDACTED:secret]; Path=/; HttpOnly');
  assert.match(redact(`<username>deploy</username><password>${SECRET}</password>`).text, /<username>deploy<\/username><password>\[REDACTED:xml_password\]<\/password>/);
});

const READABLE = [
  'Change the default password before you deploy.',
  'A machine learning password manager stores nothing in plain text.',
  'machine github.com login octocat password $GITHUB_TOKEN',
  '<password>${env.NEXUS_PASSWORD}</password>',
  '<password></password>',
  `"auth": "${b64('hello world, no colon here')}"`,
  '"auth": "required"',
  'client-certificate-data: LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0t',
  'cookie: { secure: true, sameSite: "strict" }',
  'Cookie: none sent with this request',
];

for (const text of READABLE) {
  test(`leaves ${JSON.stringify(text.slice(0, 50))} readable`, () => {
    assert.equal(redact(text).text, text);
  });
}

test('a curl -H cookie is masked once, not twice', () => {
  const out = redact(`curl -H "Cookie: sessionid=${SECRET}" https://app.example.com/api`);
  assert.equal(out.text, 'curl -H "Cookie: [REDACTED:secret]" https://app.example.com/api');
  assert.equal(out.count, 1);
});

test('redacting twice changes nothing more', () => {
  for (const [, text] of LEAKS) {
    const once = redact(text).text;
    assert.equal(redact(once).text, once);
  }
});
