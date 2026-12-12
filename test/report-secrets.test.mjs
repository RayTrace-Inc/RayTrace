import test from 'node:test';
import assert from 'node:assert/strict';
import { formatReport, redactSecrets } from '../src/report.mjs';

// Fake values in the same shape as real ones, built from parts so this file
// holds nothing a secret scanner would flag.
const STRIPE = 'sk_' + 'live_' + '51HxQaB2c3D4e5F6g7H8i9J0kLmNoPqRsT';
const GOOGLE = 'AIza' + 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q';
const SLACK = 'https://hooks.slack.com/services/' + 'T0123ABCD/B0456EFGH/aBcDeFgHiJkLmNoPqRsTuVwX';
const GITLAB = 'glpat-' + 'Ab12Cd34Ef56Gh78Ij90';
const JWT = 'eyJhbGciOiJIUzI1NiJ9' + '.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
const NPM = 'npm_' + 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789';
const HF = 'hf_' + 'aBcDeFgHiJkLmNoPqRsTuVwXyZ012345';
const PASSWORD = 'S3cr3tP4ssw0rd!';

// Each case from issue #224: the command, the secret it holds, and what
// should still be readable afterwards.
const LEAKS = [
  ['Stripe key', `stripe charges create --api-key ${STRIPE}`, STRIPE, 'stripe charges create --api-key [REDACTED]'],
  ['Stripe webhook secret', `export WEBHOOK=${'whsec_' + 'aBcDeFgHiJkLmNoPqRsT'}`, 'whsec_aBcD', 'export WEBHOOK=[REDACTED]'],
  ['Google API key', `curl "https://maps.googleapis.com/maps/api/geocode/json?address=x&key=${GOOGLE}"`, GOOGLE, 'json?address=x&key=[REDACTED]"'],
  ['Slack webhook', `curl -X POST ${SLACK}`, 'T0123ABCD/B0456EFGH', 'curl -X POST [REDACTED]'],
  ['GitLab token in a clone URL', `git clone https://oauth2:${GITLAB}@gitlab.com/acme/app.git`, GITLAB, 'git clone https://oauth2:[REDACTED]@gitlab.com/acme/app.git'],
  ['password in a database URL', `psql postgres://admin:${PASSWORD}@db.internal:5432/prod`, PASSWORD, 'psql postgres://admin:[REDACTED]@db.internal:5432/prod'],
  ['JWT', `node login.js --session ${JWT}`, 'dozjgNryP4J3', 'node login.js --session [REDACTED]'],
  ['npm token', `npm publish --//registry.npmjs.org/:_auth ${NPM}`, NPM, 'npm publish --//registry.npmjs.org/:_auth [REDACTED]'],
  ['Hugging Face token', `huggingface-cli login --token ${HF}`, HF, 'huggingface-cli login --token [REDACTED]'],
  ['--password with a space', `mysql -u root --password ${PASSWORD}`, PASSWORD, 'mysql -u root --password [REDACTED]'],
  ['--token with a quoted value', `gh-tool --token "abcdef123456789xyz"`, 'abcdef123456789xyz', 'gh-tool --token "[REDACTED]"'],
];

for (const [name, command, secret, readable] of LEAKS) {
  test(`report masks: ${name}`, () => {
    const { text, count } = redactSecrets(command);
    assert.ok(!text.includes(secret), `${name} leaked: ${text}`);
    assert.ok(text.includes(readable), `expected "${readable}" in: ${text}`);
    assert.equal(count, 1, 'counted once, not once per rule');
  });
}

test('ordinary commands stay exactly as they were', () => {
  for (const command of [
    'npm test',
    'git clone https://github.com/acme/app.git',
    'git push origin main',
    'psql postgres://localhost:5432/dev',
    'psql postgres://admin@db.internal/prod',
    'psql "postgres://admin:$DB_PASSWORD@db.internal/prod"',
    'curl https://api.example.com/v1/items?page=2',
    'gh auth login --token $GITHUB_TOKEN',
    'deploy --token ${DEPLOY_TOKEN}',
    'ssh-keygen -t ed25519 --password-file ./secret.txt',
    'docker login --password-stdin',
    'kubectl create secret generic app --from-file=./creds.json',
    'python -m pip install scikit-learn',
    'stripe listen --forward-to localhost:4242/webhook',
  ]) {
    const { text, count } = redactSecrets(command);
    assert.equal(text, command);
    assert.equal(count, 0, command);
  }
});

test('formatReport redacts secrets before wrapping in <code> tags and ignores short non-secrets', () => {
  const withSecret = formatReport({
    id: 'tr_1',
    status: 'complete',
    model: 'claude-sonnet-4',
    callVerifications: [{ kind: 'command', proposed: 'curl --token mysecret123', exit_code: 0, verified: true }],
  });
  assert.match(withSecret, /<code>curl --token \[REDACTED\]<\/code>/);
  assert.match(withSecret, /1 value that looked like secrets was hidden\./);

  const withShortValue = formatReport({
    id: 'tr_2',
    status: 'complete',
    model: 'claude-sonnet-4',
    callVerifications: [{ kind: 'command', proposed: 'export API_KEY=abc', exit_code: 0, verified: true }],
  });
  assert.match(withShortValue, /<code>export API_KEY=abc<\/code>/);
  assert.doesNotMatch(withShortValue, /\[REDACTED\]/);
  assert.doesNotMatch(withShortValue, /hidden\./);
});

// A secret on the command line is not always behind a generic flag: `-p` is
// docker's password flag, and `aws configure set` names the setting it writes.
test('a password or key handed to a short or provider flag is masked too', () => {
  const AWS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd';
  for (const [command, expected] of [
    [`docker login -p ${PASSWORD} -u me`, 'docker login -p [REDACTED] -u me'],
    [`aws configure set aws_secret_access_key ${AWS}`, 'aws configure set aws_secret_access_key [REDACTED]'],
  ]) {
    const { text, count } = redactSecrets(command);
    assert.equal(count, 1, command);
    assert.equal(text, expected);
  }
  // A flag whose name only starts with a secret word has no value to hide, and
  // an unset `-p` must not eat the next flag.
  for (const command of ['curl --password-stdin https://x', 'curl -p -x https://x', 'npm run build --token-limit 4096']) {
    assert.equal(redactSecrets(command).count, 0, command);
  }
});

// `-p` is the parents/patch flag in most tools. Only the programs where it is
// a password flag may lose the value after it (review on #443).
test('a spaced -p is masked only where it is a password flag', () => {
  const MYSQL = 'S3cretPass1';
  for (const [command, expected] of [
    [`mysql -u root -p ${MYSQL}`, `mysql -u root -p [REDACTED]`],
    [`mysql -u root -p${MYSQL}`, `mysql -u root -p[REDACTED]`],
    [`sshpass -p ${MYSQL} ssh host`, `sshpass -p [REDACTED] ssh host`],
    [`podman login -p ${MYSQL} -u me`, `podman login -p [REDACTED] -u me`],
  ]) {
    assert.equal(redactSecrets(command).text, expected, command);
  }
  // Same shape, different program: the value is a path or a port, not a secret.
  for (const command of ['mkdir -p src/components', 'mkdir -p node_modules/foo', 'git add -p src/index.ts', 'pg_dump -p 5432 db']) {
    assert.equal(redactSecrets(command).text, command, command);
    assert.equal(redactSecrets(command).count, 0, command);
  }
});

// A generic secret word without a dash is part of a sentence, not a flag.
test('a dashless secret word keeps the word after it readable', () => {
  for (const command of ['grep -r secret controllers', 'echo token rotation', 'rg password src/config']) {
    assert.equal(redactSecrets(command).text, command, command);
    assert.equal(redactSecrets(command).count, 0, command);
  }
});

// `aws configure set` names the setting it writes, with no dash to key on.
test('aws configure set masks a session token as well as a secret access key', () => {
  const VALUE = 'AbCdEf1234567890XyZw';
  for (const setting of ['aws_secret_access_key', 'aws_session_token']) {
    assert.equal(redactSecrets(`aws configure set ${setting} ${VALUE}`).text, `aws configure set ${setting} [REDACTED]`);
  }
});

// #318 required report to keep masking values the canonical redactor considers
// ordinary. Extending the name list must not remove that strictness.
test('report keeps strict masking the canonical redactor does not provide', () => {
  for (const [command, secret] of [
    ['token=12345678', '12345678'],
    ['export API_KEY=x7Kq9pZ2', 'x7Kq9pZ2'],
    ['export AUTH_TOKEN=correcthorsebatterystaple', 'correcthorsebatterystaple'],
    ['curl --token mysecret123', 'mysecret123'],
  ]) {
    assert.ok(!redactSecrets(command).text.includes(secret), command);
    assert.ok(redactSecrets(command).count >= 1, command);
  }
});

test('extended names do not mask ordinary settings or flag names', () => {
  for (const command of [
    'export bypass=S3cr3tP4ssw0rd!',
    'export MY_KEY=S3cr3tP4ssw0rd!',
    'export PASS_RATE=S3cr3tP4ssw0rd!',
    'git clone git@github.com:acme/app.git',
    'https://oauth2@host',
    'Cookie: { secure: true }',
    'myCookie: theme=dark; sessionid=S3cr3tP4ssw0rd!',
  ]) {
    assert.equal(redactSecrets(command).text, command, command);
    assert.equal(redactSecrets(command).count, 0, command);
  }
});

test('a masked curl line keeps $ sequences literal instead of re-inserting itself', () => {
  // `masked` is built from the command text and was passed to `String.replace`
  // as a replacement *string*, so JS expanded `$&`, `` $` ``, `$'` and `$$`
  // inside it. `$&` re-inserted the whole unmasked line -- password and all.
  const PASS = 'S3cr3tP4ssw0rd!';
  const cases = [
    `curl -u admin:${PASS} https://e.com/api`,
    `curl -u admin:${PASS} https://e.com/api?q=$&`,
    `curl -u admin:${PASS} https://e.com/api?pid=$$`,
    `curl -u admin:${PASS} -H $'X-Trace: 1' https://e.com/api\nls -la`,
  ];
  for (const command of cases) {
    const { text, count } = redactSecrets(command);
    assert.equal(count, 1, command);
    assert.ok(!text.includes(PASS), `password still present: ${text}`);
    assert.ok(text.includes('admin:[REDACTED]'), text);
  }
  // The `$` sequences themselves survive; only the password is replaced.
  assert.equal(redactSecrets(`curl -u admin:${PASS} https://e.com/api?q=$&`).text,
    'curl -u admin:[REDACTED] https://e.com/api?q=$&');
  assert.equal(redactSecrets(`curl -u admin:${PASS} https://e.com/api?pid=$$`).text,
    'curl -u admin:[REDACTED] https://e.com/api?pid=$$');
});
