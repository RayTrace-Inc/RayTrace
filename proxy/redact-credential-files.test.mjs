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

test('masks passwords in .pgpass entries while preserving the other fields', () => {
  const cases = [
    [`db.internal:5432:app:admin:${SECRET}`, `db.internal:5432:app:admin:[REDACTED:pgpass_password]`],
    [`*:*:*:admin:${SECRET}`, `*:*:*:admin:[REDACTED:pgpass_password]`],
    [`localhost:*:*:postgres:${SECRET}`, `localhost:*:*:postgres:[REDACTED:pgpass_password]`],
  ];

  for (const [input, expected] of cases) {
    assert.equal(redact(input).text, expected);
  }
});

test('masks multiple .pgpass entries without changing unrelated lines', () => {
  const input = [
    `db.internal:5432:app:admin:${SECRET}`,
    'ordinary output',
    `localhost:*:*:postgres:${SECRET}`,
  ].join('\n');

  const output = redact(input).text;

  assert.ok(!output.includes(SECRET));
  assert.equal(
    output,
    [
      'db.internal:5432:app:admin:[REDACTED:pgpass_password]',
      'ordinary output',
      'localhost:*:*:postgres:[REDACTED:pgpass_password]',
    ].join('\n'),
  );
});

test('does not mistake ordinary colon-separated text for .pgpass entries', () => {
  for (const input of [
    'a:b:c:d:e',
    '12:34:56:78:90',
    '/etc/passwd:root:x:0:0',
    'db.internal:not-a-port:app:admin:ordinary-text',
  ]) {
    assert.equal(redact(input).text, input);
  }
});

test('masks .pgpass passwords with escaped colons and keeps references and markers', () => {
  assert.equal(
    redact(String.raw`db\:internal:5432:app:ad\:min:pa\:ss`).text,
    String.raw`db\:internal:5432:app:ad\:min:[REDACTED:pgpass_password]`,
  );
  for (const input of [
    '*:*:*:*:$PGPASS',
    '*:*:*:*:${PGPASS}',
    'db:5432:app:admin:[REDACTED]',
    'db:5432:app:admin:[REDACTED:pgpass_password]',
  ]) {
    assert.equal(redact(input).text, input);
  }
});

test('leaves .pgpass comment lines with entry-shaped text unchanged', () => {
  const input = `# db.internal:5432:app:admin:${SECRET}`;
  assert.equal(redact(input).text, input);
});

test('masks multiple .pgpass entries separated by CRLF and preserves line endings', () => {
  const input = [
    `db.internal:5432:app:admin:${SECRET}`,
    `localhost:*:*:postgres:${SECRET}`,
  ].join('\r\n');
  const output = redact(input).text;

  assert.ok(!output.includes(SECRET));
  assert.equal(
    output,
    [
      'db.internal:5432:app:admin:[REDACTED:pgpass_password]',
      'localhost:*:*:postgres:[REDACTED:pgpass_password]',
    ].join('\r\n'),
  );
});

test('leaves numeric-only .pgpass hostnames unchanged, with or without leading spaces', () => {
  for (const input of [
    `12:5432:app:admin:${SECRET}`,
    `  12:5432:app:admin:${SECRET}`,
  ]) {
    assert.equal(redact(input).text, input);
  }
});

test('masks .pgpass entries with leading whitespace and a valid hostname', () => {
  assert.equal(
    redact(`  db.internal:5432:app:admin:${SECRET}`).text,
    '  db.internal:5432:app:admin:[REDACTED:pgpass_password]',
  );
});

test('leaves indented .pgpass comment lines unchanged', () => {
  const input = `  # db.internal:5432:app:admin:${SECRET}`;
  assert.equal(redact(input).text, input);
});

test('does not mistake compiler diagnostics for .pgpass entries', () => {
  const inputs = [
    "src/main.c:12:5: error: expected ';' before return",
    'app.ts:14:22: warning: unused variable x',
    'main.go:7:2: undefined: foo',
  ];

  for (const input of inputs) {
    assert.equal(redact(input).text, input);
  }
});

test('allows whitespace in the .pgpass password field', () => {
  const input = '*:*:*:alice:pass word 9';

  assert.equal(
    redact(input).text,
    '*:*:*:alice:[REDACTED:pgpass_password]',
  );
});
