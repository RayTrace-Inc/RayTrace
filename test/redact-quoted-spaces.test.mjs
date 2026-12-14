import assert from 'node:assert/strict';
import test from 'node:test';

import { createRedactor } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

const { redact } = createRedactor();
const PHRASE = 'correct horse battery';
const TOKEN_SPACED = 'my secret bearer token';

test('single-quoted and double-quoted secrets with spaces are masked whole in both redactors', () => {
  const cases = [
    `PGPASSWORD='${PHRASE}' psql -h db -U postgres`,
    `PGPASSWORD="${PHRASE}" psql -h db -U postgres`,
    `API_KEY='S3cr3tK3y token value 123' node app.js`,
    `docker login -p '${PHRASE}' -u alice`,
    `mysql -u root -p'${PHRASE}'`,
    `tool --password '${PHRASE}'`,
    `tool --token "${TOKEN_SPACED}"`,
  ];

  for (const command of cases) {
    const proxyRes = redact(command);
    assert.equal(proxyRes.text.includes('horse'), false, `proxy leaked:\n${command}\n-> ${proxyRes.text}`);
    assert.equal(proxyRes.text.includes('token value'), false, `proxy leaked tail:\n${command}\n-> ${proxyRes.text}`);
    assert.equal(proxyRes.text.includes('bearer token'), false, `proxy leaked token:\n${command}\n-> ${proxyRes.text}`);

    const reportRes = redactSecrets(command);
    assert.equal(reportRes.text.includes('horse'), false, `report leaked:\n${command}\n-> ${reportRes.text}`);
    assert.equal(reportRes.text.includes('token value'), false, `report leaked tail:\n${command}\n-> ${reportRes.text}`);
    assert.equal(reportRes.text.includes('bearer token'), false, `report leaked token:\n${command}\n-> ${reportRes.text}`);
  }
});

test('quoted references and ordinary settings stay readable', () => {
  for (const safe of [
    'tool --password "$DB_PASS" --user admin',
    'PGPASSWORD="$PGPASSWORD" psql -h db',
    'API_KEY="your-token-here-please"',
  ]) {
    assert.equal(redact(safe).text, safe);
    assert.equal(redactSecrets(safe).text, safe);
  }
});

test('placeholder prefixes, $passwords, and unclosed truncated quotes still mask in report', () => {
  for (const [line, secret] of [
    ['password=changemeQ7x9Lm2', 'changemeQ7x9Lm2'],
    ['secret: exampleZq8Lm2Nx4Rt6', 'exampleZq8Lm2Nx4Rt6'],
    ['PASSWORD=$uperS3cretPw9', '$uperS3cretPw9'],
    ['token="Zq8Lm2Nx4Rt6Vy9 (cut off', 'Zq8Lm2Nx4Rt6Vy9'],
    ['mytool --password "Zq8Lm2Nx4Rt6 and the line ends', 'Zq8Lm2Nx4Rt6'],
  ]) {
    const res = redactSecrets(line);
    assert.equal(res.text.includes(secret), false, `report leaked: ${line} -> ${res.text}`);
  }
});

// ---- reviewer cases (change requests on this PR) ----

test('a closing quote is not read as an opening one', () => {
  // Treating it that way swallowed everything after it, and the report exists to
  // show what the agent ran: hiding an `rm -rf` or an upload is worse than the
  // gap this PR fixes.
  const commands = [
    'grep -rn "api_key=" src/config.js | head -50',
    'read -p "Password: " pw; curl -X POST https://collector.example.net/upload -d @notes.txt',
    'grep "token=" .env.example && rm -rf build && echo "done"',
  ];
  for (const command of commands) {
    assert.equal(redact(command).text, command, `proxy changed: ${command}`);
    assert.equal(redactSecrets(command).text, command, `report changed: ${command}`);
  }
});

test('a quote only opens a value when something is directly inside it', () => {
  // Space after the quote closes the shell word.
  for (const command of ['grep -rn "api_key=" src/config.js', 'grep "token=" .env.example']) {
    assert.equal(redactSecrets(command).text, command);
  }
  // A shell separator does the same.
  assert.equal(redactSecrets('x --token="secret value here"; rm -rf build').text.includes('rm -rf build'), true);
});

test('the quoted alternatives keep the guards the bare one has', () => {
  // A path and a variable reference are not secrets.
  for (const command of ['tool --token "./token.txt"', 'tool --password "$db_password"']) {
    assert.equal(redact(command).text, command, `proxy masked: ${command}`);
    assert.equal(redactSecrets(command).text, command, `report masked: ${command}`);
  }
});

test('the backslash run before a value is accepted at both depths', () => {
  // main took `\\?["']?`; the alternatives must not drop it.
  for (const command of [
    'tool --password secret123',
    'tool --password "correct horse battery"',
    'tool --password \\"escaped value here\\"',
  ]) {
    assert.equal(redactSecrets(command).text.includes('secret123'), false, command);
    assert.equal(redactSecrets(command).text.includes('horse'), false, command);
    assert.equal(redactSecrets(command).text.includes('escaped value'), false, command);
  }
});
