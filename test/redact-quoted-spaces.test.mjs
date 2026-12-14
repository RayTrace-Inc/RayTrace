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

// ---- review round 4: the two problems in the report patterns ----

test('a bare flag value is masked again, not left readable', () => {
  // The bare alternative in FLAG_SECRET, STANDALONE_P and GLUED_PASSWORD lost its
  // capturing group, so `maskQuoted(match, prefix, dbl, sgl, bare)` received the
  // single-quoted value in `bare` and a plain `--password value` had no value at
  // all. Lines are redacted one alternative at a time, so any line starting with
  // the flag was affected.
  for (const command of [
    '--password Zq8Lm2Nx4Rt6',
    '--token abcdefgh12345',
    'curl --secret Zq8Lm2Nx4Rt6 https://example.test',
  ]) {
    const out = redactSecrets(command).text;
    assert.equal(out.includes('Zq8Lm2Nx4Rt6') || out.includes('abcdefgh12345'), false, `leaked: ${out}`);
  }
  // The `-p` forms, where `-p` means a password.
  for (const command of ['docker login -p Zq8Lm2Nx4Rt6', 'mysql -u root -pZq8Lm2Nx4Rt6']) {
    assert.equal(redactSecrets(command).text.includes('Zq8Lm2Nx4Rt6'), false, command);
  }
});

test('the quoted alternatives cannot swallow a command after the quote', () => {
  // They used to take a closing quote as an opening one. The same rule the
  // earlier round added to the assignment patterns has to hold here, and the
  // value must run to its own closing quote rather than to a separator inside it.
  for (const command of [
    'grep -rn "token=" src/app.js && rm -rf build',
    'echo "api_key=" && rm -rf build',
    'grep -rn "secret=" . && rm -rf build',
    '--token "console.log(\'token=\')" && rm -rf build',
  ]) {
    const out = redactSecrets(command).text;
    assert.equal(out.includes('rm -rf build'), true, `command hidden: ${command} -> ${out}`);
  }
});

test('a path or variable is readable in every flag form', () => {
  // `docker login -p <path>` masks its value on main too, quoted or not, so it
  // is left exactly as it was -- this PR does not change what `-p` does.
  for (const command of [
    '--token "./token.txt"',
    '--password "$db_password"',
  ]) {
    const out = redactSecrets(command).text;
    assert.equal(out, command, `masked a non-secret: ${command} -> ${out}`);
  }
});

test('closing quotes before spaces, pipes, and commas keep trailing rm/echo visible in both redactors', () => {
  for (const command of [
    'grep -rn " --token " src && rm -rf build',
    'grep -rn " --password " . | xargs rm -f',
    'console.log("token:", token); fs.rmSync("x")',
    'grep " --token " src && echo "done"',
  ]) {
    const proxyOut = redact(command).text;
    const reportOut = redactSecrets(command).text;
    assert.equal(proxyOut.includes('rm') || proxyOut.includes('echo'), true, `proxy hid command: ${proxyOut}`);
    assert.equal(reportOut.includes('rm') || reportOut.includes('echo'), true, `report hid command: ${reportOut}`);
    assert.equal(proxyOut, command, `proxy altered: ${command} -> ${proxyOut}`);
    assert.equal(reportOut, command, `report altered: ${command} -> ${reportOut}`);
  }
});

test('quoted secrets starting with a separator are still masked in both redactors', () => {
  for (const [command, secret] of [
    ['tool --password ";xY9kk2Lmq8"', ';xY9kk2Lmq8'],
    ["tool --token '>aB3dE5fG7hJ9'", '>aB3dE5fG7hJ9'],
    ['password=",Abcd1234xyz!"', ',Abcd1234xyz!'],
  ]) {
    assert.equal(redact(command).text.includes(secret), false, `proxy leaked: ${command}`);
    assert.equal(redactSecrets(command).text.includes(secret), false, `report leaked: ${command}`);
  }
});
