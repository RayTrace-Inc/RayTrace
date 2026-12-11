import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { redact, redactValue, createRedactor, envSecretValues, compileExtraPatterns, looksLikeSecretValue, shannonEntropy, marker, redactionSettings } from './redact.mjs';

// Test secrets are assembled at runtime from obviously fake parts, so the
// file itself never contains a string that secret scanners (or people
// grepping a checkout) would mistake for a real credential.
const fake = (prefix, body) => `${prefix}${body}`;
const mixed = (length, seed = 7) => {
  const alphabet = 'aB3dE5fG7hJ9kLmN2pQ4rS6tU8vWxYz';
  let out = '';
  for (let i = 0; i < length; i += 1) out += alphabet[(i * seed + 3) % alphabet.length];
  return out;
};
const FAKE = {
  github: fake('gh' + 'p_', mixed(36)),
  githubFine: fake('github' + '_pat_', `11ABCDEFG0${mixed(72, 5)}`),
  aws: fake('AK' + 'IA', 'IOSFODNN7EXAMPLE'),
  awsSecret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  openai: fake('sk-' + 'proj-', mixed(48, 11)),
  anthropic: fake('sk-' + 'ant-api03-', mixed(80, 13)),
  stripe: fake('sk' + '_live_', mixed(24, 3)),
  slack: fake('xo' + 'xb-', `123456789012-1234567890123-${mixed(24, 9)}`),
  jwt: ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('.'),
};
const PEM = ['-----BEGIN ' + 'RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7MaN', 'k3fZ0aLWm6tG7cGh4y5Wd9N1vXfL', '-----END ' + 'RSA PRIVATE KEY-----'].join('\n');

test('known token formats are masked with their type', () => {
  const cases = [
    [FAKE.github, 'github_token'],
    [FAKE.githubFine, 'github_token'],
    [FAKE.aws, 'aws_access_key_id'],
    [FAKE.openai, 'openai_key'],
    [FAKE.anthropic, 'anthropic_key'],
    [FAKE.stripe, 'stripe_key'],
    [FAKE.slack, 'slack_token'],
    [FAKE.jwt, 'jwt'],
  ];
  for (const [secret, type] of cases) {
    const { text, count, counts } = redact(`export TOKEN_VALUE ${secret} # from the shell`);
    assert.equal(text, `export TOKEN_VALUE ${marker(type)} # from the shell`, type);
    assert.equal(count, 1, type);
    assert.deepEqual(counts, { [type]: 1 }, type);
  }
});

test('an Anthropic key is labelled as Anthropic, not as a generic sk- key', () => {
  assert.equal(redact(`key ${FAKE.anthropic}`).text, `key ${marker('anthropic_key')}`);
});

test('private key blocks are masked whole, across lines', () => {
  const { text, counts } = redact(`cat ~/.ssh/id_rsa\n${PEM}\ndone`);
  assert.equal(text, `cat ~/.ssh/id_rsa\n${marker('private_key')}\ndone`);
  assert.deepEqual(counts, { private_key: 1 });
});

test('AWS secret keys are masked after their name, the name kept', () => {
  const { text } = redact(`aws_secret_access_key = ${FAKE.awsSecret}`);
  assert.equal(text, `aws_secret_access_key = ${marker('aws_secret_access_key')}`);
});

test('Authorization headers keep the scheme and lose the credential', () => {
  const { text } = redact(`curl -H "Authorization: Bearer ${mixed(40)}" https://api.example.com`);
  assert.equal(text, `curl -H "Authorization: Bearer ${marker('authorization')}" https://api.example.com`);
  assert.equal(redact(`x-api-key: ${mixed(32, 3)}`).text, `x-api-key: ${marker('authorization')}`);
});

test('high-entropy values next to secret words are masked; the key name stays', () => {
  const value = mixed(32, 17);
  assert.equal(redact(`API_KEY=${value}`).text, `API_KEY=${marker('secret')}`);
  assert.equal(redact(`{"client_secret": "${value}"}`).text, `{"client_secret": "${marker('secret')}"}`);
  assert.equal(redact(`db.password: Tr0ub4dor&3x`).text, `db.password: ${marker('secret')}`);
});

test('ordinary settings next to secret words survive', () => {
  for (const line of [
    'max_tokens=4096',
    'token_limit: 128000',
    'password: changeme123',
    'API_KEY=$OPENAI_API_KEY',
    'api_key = process.env.OPENAI_API_KEY',
    'SECRET_FILE=./config/secret.json',
    'token: your-token-here-please',
    'secret_key: xxxxxxxxxxxxxxxxxxxx',
    'auth_key=https://auth.example.com/keys',
  ]) {
    assert.equal(redact(line).text, line, line);
  }
});

test('git SHAs and UUIDs are never treated as secrets', () => {
  const log = [
    'commit 9fceb02d0ae598e95dc970b74767f19372d61af8',
    'Merge: 1a2b3c4 5d6e7f8',
    'request id 123e4567-e89b-12d3-a456-426614174000',
    'cache_key: 9fceb02d0ae598e95dc970b74767f19372d61af8',
    'session_token=123e4567-e89b-12d3-a456-426614174000',
    'sha256: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  ].join('\n');
  const { text, count } = redact(log);
  assert.equal(text, log);
  assert.equal(count, 0);
});

test('kebab-case words that start with sk- are not OpenAI keys', () => {
  const line = 'see docs/sk-learn-pipeline-overview-for-beginners.md';
  assert.equal(redact(line).text, line);
});

test('.env secrets and URL credentials are masked while ordinary settings stay readable', () => {
  const randomSecret = mixed(20, 17);
  const env = [
    '# local settings',
    'DATABASE_URL="postgres://app:hunter2hunter2@localhost/app"',
    'REPLICA_URL="https://user:hunter2hunter2@db.example.com/app"',
    'CUSTOM_URI=https://admin:passw0rd99@service.internal/v1',
    'export INTERNAL_TOKEN=plainwordsbutsecret',
    `UNMARKED_VALUE=${randomSecret}`,
    'DEBUG=true',
    'PORT=3000',
    'NODE_ENV=production',
    'TZ=America/New_York',
    'LANG=en_US.UTF-8',
    'SMTP_HOST=smtp.example.com',
    'CONTENT_TYPE=application/json',
    'SHORT=abc',
    'HOME_DIR=~/projects',
    'PUBLIC_API=https://api.example.com/v1',
  ].join('\n');
  const values = envSecretValues(env);
  assert.deepEqual(values, [
    'postgres://app:hunter2hunter2@localhost/app',
    'https://user:hunter2hunter2@db.example.com/app',
    'https://admin:passw0rd99@service.internal/v1',
    'plainwordsbutsecret',
    randomSecret,
  ]);
  const redactor = createRedactor({ envValues: values });
  const { text, counts } = redactor.redact(
    `production America/New_York smtp.example.com connecting with plainwordsbutsecret and ${randomSecret} to postgres://app:hunter2hunter2@localhost/app and https://user:hunter2hunter2@db.example.com/app on port 3000`,
  );
  assert.equal(
    text,
    `production America/New_York smtp.example.com connecting with ${marker('env_value')} and ${marker('env_value')} to ${marker('env_value')} and ${marker('env_value')} on port 3000`,
  );
  assert.deepEqual(counts, { env_value: 4 });
});

test('secret-named .env keys including *_PASS and placeholder-prefixed values are still masked', () => {
  const values = envSecretValues([
    'DB_PASSWORD=testing-pass-2024',
    'SECRET=my_super_secret_pw',
    'ADMIN_PASS=hunter2secret',
    'SMTP_PASS=smtp_pass_1234',
    'APP_ENV=test_environment',
  ].join('\n'));
  assert.deepEqual(values, [
    'testing-pass-2024',
    'my_super_secret_pw',
    'hunter2secret',
    'smtp_pass_1234',
  ]);
});

test('URLs with high-entropy path segments or secret query params stay masked while ordinary URLs stay readable', () => {
  const slackHook = 'https://hooks.slack.com/services/T0AAAA/B0BBBB/q8Hk2mLx9pZr4vTn7wYc';
  const discordHook = 'https://discord.com/api/webhooks/1234567890/AbCdEfGhIjKlMnOpQrStUvWx';
  const statusPing = 'https://api.example.com/ping?token=9f8e7d6c5b4a3210fedcba98';
  const uploadTarget = 'https://bucket.s3.amazonaws.com/x?X-Amz-Signature=0123456789abcdef0123456789abcdef';
  const values = envSecretValues([
    `SLACK_HOOK=${slackHook}`,
    `DISCORD_WEBHOOK=${discordHook}`,
    `STATUS_PING=${statusPing}`,
    `UPLOAD_TARGET=${uploadTarget}`,
    'PUBLIC_API=https://api.example.com/v1',
    'HEALTH_URL=https://api.example.com/health-check?page=1',
  ].join('\n'));
  assert.deepEqual(values, [slackHook, discordHook, statusPing, uploadTarget]);
});

test('a longer .env value containing a shorter one is masked whole', () => {
  const redactor = createRedactor({ envValues: ['abcdefgh', 'abcdefgh-ijklmnop'] });
  assert.equal(redactor.redact('v=abcdefgh-ijklmnop').text, `v=${marker('env_value')}`);
});

test('redaction is idempotent', () => {
  const input = `GITHUB_TOKEN=${FAKE.github}\nAuthorization: Bearer ${mixed(40)}\npassword: "${mixed(20, 3)}"\n${PEM}`;
  const once = redact(input);
  const twice = redact(once.text);
  assert.equal(twice.text, once.text);
  assert.equal(twice.count, 0);
  assert.ok(once.count >= 4);
});

test('several secrets in one text are each masked and counted by type', () => {
  const { text, count, counts } = redact(`gh=${FAKE.github} aws=${FAKE.aws} again=${FAKE.github}`);
  assert.doesNotMatch(text, /gh[p]_|AK[I]A/);
  assert.equal(count, 3);
  assert.deepEqual(counts, { github_token: 2, aws_access_key_id: 1 });
});

test('turning redaction off returns the text untouched', () => {
  const redactor = createRedactor({ enabled: false });
  const input = `token ${FAKE.github}`;
  assert.deepEqual(redactor.redact(input), { text: input, count: 0, counts: {} });
  assert.equal(redactor.enabled, false);
});

test('user-defined patterns add their own types', () => {
  const redactor = createRedactor({ extraPatterns: [
    { type: 'Internal ID', pattern: 'ACME-[0-9]{6}' },
    /corp-secret-\w+/,
  ] });
  const { text, counts } = redactor.redact('ticket ACME-123456 uses corp-secret-blue');
  assert.equal(text, `ticket ${marker('internal_id')} uses ${marker('custom')}`);
  assert.deepEqual(counts, { internal_id: 1, custom: 1 });
});

test('invalid user patterns fail loudly', () => {
  assert.throws(() => compileExtraPatterns(['(unclosed']), /invalid redaction pattern #1/);
  assert.throws(() => compileExtraPatterns([{ pattern: 'x*' }]), /matches empty text/);
  assert.throws(() => compileExtraPatterns([{ pattern: 42 }]), /string or RegExp/);
});

test('redactValue masks strings inside tool arguments and results, keeping structure', () => {
  const args = {
    cmd: `curl -H "Authorization: Bearer ${mixed(40)}" https://api.example.com`,
    env: { GITHUB_TOKEN: FAKE.github, RETRIES: 3 },
    files: ['README.md', `key=${FAKE.aws}`],
    ok: true,
  };
  const { value, count, counts } = redactValue(args);
  assert.deepEqual(value, {
    cmd: `curl -H "Authorization: Bearer ${marker('authorization')}" https://api.example.com`,
    env: { GITHUB_TOKEN: marker('github_token'), RETRIES: 3 },
    files: ['README.md', `key=${marker('aws_access_key_id')}`],
    ok: true,
  });
  assert.equal(count, 3);
  assert.deepEqual(counts, { authorization: 1, github_token: 1, aws_access_key_id: 1 });
  // The input is not mutated.
  assert.equal(args.env.GITHUB_TOKEN, FAKE.github);
});

test('non-string input passes through', () => {
  assert.deepEqual(redact(undefined), { text: undefined, count: 0, counts: {} });
  assert.deepEqual(redact(''), { text: '', count: 0, counts: {} });
  assert.deepEqual(redactValue(null), { value: null, count: 0, counts: {} });
});

test('entropy separates generated values from words', () => {
  assert.ok(shannonEntropy('aaaaaaaa') === 0);
  assert.ok(shannonEntropy(mixed(32, 17)) > 3.5);
  assert.equal(looksLikeSecretValue('correcthorsebattery'), false);
  assert.equal(looksLikeSecretValue(mixed(32, 17)), true);
});

test('settings: RAYTACE_REDACT=off turns masking off', () => {
  for (const value of ['off', '0', 'false', 'no']) {
    assert.deepEqual(redactionSettings({ RAYTACE_REDACT: value }, { readFile: () => { throw new Error('unused'); } }).options, { enabled: false });
  }
});

test('settings: extra patterns from a JSON file or inline, .env values from the named files', () => {
  // Keys go through resolve() like production does: on Windows the POSIX
  // spellings would come back as E:\home\me\... and miss the mock.
  const files = {
    [resolve('/work/app', '/home/me/patterns.json')]: JSON.stringify(['ACME-\\d{6}', { type: 'ticket', pattern: 'TKT-\\d+' }]),
    [resolve('/work/app', '.env')]: 'API_TOKEN=plainwordsbutsecret\nDEBUG=true\n',
  };
  const readFile = (path) => { if (path in files) return files[path]; throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
  const { options, warnings } = redactionSettings({ RAYTACE_REDACT_PATTERNS: '/home/me/patterns.json' }, { cwd: '/work/app', readFile });
  assert.deepEqual(warnings, []);
  assert.equal(options.enabled, true);
  assert.equal(options.extraPatterns.length, 2);
  assert.deepEqual(options.envValues, ['plainwordsbutsecret']);
  const inline = redactionSettings({ RAYTACE_REDACT_PATTERNS: '["X-\\\\d{4}"]', RAYTACE_REDACT_ENV_FILES: '' }, { cwd: '/work/app', readFile });
  assert.equal(inline.options.extraPatterns.length, 1);
  assert.deepEqual(inline.options.envValues, []);
});

test('settings: a bad setting is reported and skipped, never thrown', () => {
  const readFile = (path) => { if (path === resolve('/', '/p.json')) return '{not json'; throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
  const bad = redactionSettings({ RAYTACE_REDACT_PATTERNS: '/p.json', RAYTACE_REDACT_ENV_FILES: '/nope/.env' }, { cwd: '/', readFile });
  assert.equal(bad.options.enabled, true);
  assert.deepEqual(bad.options.extraPatterns, []);
  assert.equal(bad.warnings.length, 2);
  assert.match(bad.warnings[0], /RAYTACE_REDACT_PATTERNS ignored/);
  assert.match(bad.warnings[1], /cannot read \/nope\/\.env: ENOENT/);
  // The default ./.env is optional: no warning when it is missing.
  assert.deepEqual(redactionSettings({}, { cwd: '/', readFile }).warnings, []);
  const invalid = redactionSettings({ RAYTACE_REDACT_PATTERNS: '["(unclosed"]' }, { cwd: '/', readFile });
  assert.match(invalid.warnings[0], /invalid redaction pattern/);
});

test('secrets inside JSON-escaped serialized strings are masked without corrupting JSON escaping', () => {
  const secretToken = mixed(32, 19);
  const secretPwd = `${mixed(14, 23)}!`;
  const inner = JSON.stringify({
    token: secretToken,
    password: secretPwd,
    AWS_SECRET_ACCESS_KEY: FAKE.awsSecret,
    cmd: `PASSWORD="${secretPwd}" ./run.sh`,
  });
  const wrapped = { output: JSON.stringify({ body: inner }) };
  const { value, count, counts } = redactValue(wrapped);
  assert.equal(count, 4);
  assert.equal(counts.aws_secret_access_key, 1);
  assert.equal(counts.secret, 3);
  assert.equal(value.output.includes(secretToken), false);
  assert.equal(value.output.includes(secretPwd), false);
  assert.equal(value.output.includes(FAKE.awsSecret), false);
  const parsedBody = JSON.parse(JSON.parse(value.output).body);
  assert.deepEqual(parsedBody, {
    token: marker('secret'),
    password: marker('secret'),
    AWS_SECRET_ACCESS_KEY: marker('aws_secret_access_key'),
    cmd: `PASSWORD="${marker('secret')}" ./run.sh`,
  });
  assert.equal(redactValue(value).count, 0, 'JSON-escaped redaction stays idempotent');
});

test('redactValue masks unprefixed credentials under parsed object keys and headers', () => {
  const bearer = mixed(32, 3);
  const xApiKey = mixed(32, 5);
  const toolKey = mixed(30, 7);
  const pwd = mixed(14, 9);
  const payload = {
    headers: {
      authorization: `Bearer ${bearer}`,
      'x-api-key': [xApiKey],
    },
    input: {
      endpoint: 'https://staging.example.com/hook',
      api_key: toolKey,
      password: pwd,
      AWS_SECRET_ACCESS_KEY: FAKE.awsSecret,
      placeholder_api_key: 'your_api_key_here',
      commit_token: '0123456789abcdef0123456789abcdef',
    },
  };
  const { value, count, counts } = redactValue(payload);
  assert.equal(count, 5);
  assert.equal(counts.authorization, 2);
  assert.equal(counts.aws_secret_access_key, 1);
  assert.equal(counts.secret, 2);
  assert.deepEqual(value, {
    headers: {
      authorization: `Bearer ${marker('authorization')}`,
      'x-api-key': [marker('authorization')],
    },
    input: {
      endpoint: 'https://staging.example.com/hook',
      api_key: marker('secret'),
      password: marker('secret'),
      AWS_SECRET_ACCESS_KEY: marker('aws_secret_access_key'),
      placeholder_api_key: 'your_api_key_here',
      commit_token: '0123456789abcdef0123456789abcdef',
    },
  });
  assert.equal(redactValue(value).count, 0, 'key-aware object redaction stays idempotent');
});

test('custom patterns with group preserve uncaptured prefix/suffix and handle named groups', () => {
  const plain = redact('prefix token=abcdefghij123456; next token=zzzzzzzzzz111111;', {
    extraPatterns: [{ type: 'custom', pattern: 'token=([a-z0-9]{10,});', group: 1 }],
    assignments: false,
  });
  assert.equal(plain.text, 'prefix token=[REDACTED:custom]; next token=[REDACTED:custom];');
  assert.equal(plain.count, 2);

  const named = redact('token=abcdefghij123456', {
    extraPatterns: [{ type: 'custom', pattern: '(?<k>token)=(?<v>[a-z0-9]{10,})', group: 2 }],
    assignments: false,
  });
  assert.equal(named.text, 'token=[REDACTED:custom]');
  assert.equal(named.count, 1);
  assert.equal(redact(named.text, {
    extraPatterns: [{ type: 'custom', pattern: '(?<k>token)=(?<v>[a-z0-9]{10,})', group: 2 }],
    assignments: false,
  }).count, 0);
});

test('redaction stays linear on adversarial ReDoS inputs and still masks trailing secrets', () => {
  const secret = mixed(28, 17);
  const payloads = [
    `${'x'.repeat(200_000)} API_KEY=${secret}`,
    `${'AbCdEf-1234567890_'.repeat(2222)} token: ${secret}`,
    `${'secret_'.repeat(10_000)} password=${mixed(14, 23)}!`,
    `${'a_'.repeat(20_000)}x auth-key=>${secret}`,
    `${'sk-'.repeat(20_000)} ${FAKE.openai}`,
    `${'token='.repeat(10_000)} client_secret:="${secret}"`,
    `https://${'a:'.repeat(40_000)} API_KEY=${secret}`,
    `${'a://'.repeat(40_000)} API_KEY=${secret}`,
  ];
  const t0 = performance.now();
  for (const payload of payloads) {
    const res = redact(payload);
    assert.equal(res.count, 1);
    assert.equal(res.text.includes(secret), false);
    assert.equal(res.text.includes(FAKE.openai), false);
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 1000, `expected linear redaction (< 1000ms for all 6 payloads), took ${elapsedMs.toFixed(1)}ms`);
});

test('linear assignment scanner preserves := and => operators and segment boundaries', () => {
  const secret = mixed(28, 17);
  assert.equal(redact(`token:=${secret}`).text, `token:=${marker('secret')}`);
  assert.equal(redact(`auth-key=>${secret}`).text, `auth-key=>${marker('secret')}`);
  assert.equal(redact(`secret__foo=${secret}`).text, `secret__foo=${secret}`);
  assert.equal(redact(`api.key=${secret}`).text, `api.key=${secret}`);
  assert.equal(redact(`my_api_key_v2="${secret}"`).text, `my_api_key_v2="${marker('secret')}"`);
  assert.equal(redact(`token_1=${secret}`).text, `token_1=${marker('secret')}`);
  assert.equal(redact(`token1=${secret}`).text, `token1=${secret}`);
});

test('canonical redactor masks OpenRouter, GitLab, npm, and Hugging Face tokens', () => {
  const tokens = [
    ['openrouter_key', 'sk-' + 'or-' + 'v1-aBcDeFgHiJkLmNoPqRsTuVwXyZ'],
    ['gitlab_token', 'glpat-' + 'Ab12Cd34Ef56Gh78Ij90'],
    ['npm_token', 'npm_' + 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789'],
    ['huggingface_token', 'hf_' + 'aBcDeFgHiJkLmNoPqRsTuVwXyZ012345'],
    ['stripe_key', 'whsec_' + 'aBcDeFgHiJkLmNoPqRsT'],
  ];
  for (const [type, token] of tokens) {
    const { text, count, counts } = redact(`output: ${token}`);
    assert.equal(text, `output: ${marker(type)}`);
    assert.equal(count, 1);
    assert.deepEqual(counts, { [type]: 1 });
  }
});

test('google API keys ending in hyphen are masked without over-matching longer tokens', () => {
  const trailingHyphen = fake('AIza', `${mixed(34, 5)}-`);
  const res = redact(`key ${trailingHyphen} done`);
  assert.equal(res.text, `key ${marker('google_api_key')} done`);
  assert.deepEqual(res.counts, { google_api_key: 1 });
  const quoted = redact(`"${trailingHyphen}"`);
  assert.equal(quoted.text, `"${marker('google_api_key')}"`);
  const tooLong = `${trailingHyphen}X`;
  assert.equal(redact(`id ${tooLong}`).count, 0);
});

test('secrets starting with x, *, ., or - are masked while repeated-character placeholders survive', () => {
  for (const prefix of ['x', 'X', '*', '.', '-']) {
    const secret = `${prefix}${mixed(24, 17)}`;
    assert.equal(looksLikeSecretValue(secret), true, prefix);
    assert.equal(redact(`API_KEY=${secret}`).text, `API_KEY=${marker('secret')}`, prefix);
    assert.equal(redactValue({ api_key: secret }).value.api_key, marker('secret'), prefix);
    assert.deepEqual(envSecretValues(`CUSTOM=${secret}`), [secret], prefix);
  }
  for (const placeholder of ['xxxxxxxxxxxxxxxxxxxx', '********************', '....................', '--------------------']) {
    assert.equal(looksLikeSecretValue(placeholder), false, placeholder);
    assert.equal(redact(`API_KEY=${placeholder}`).text, `API_KEY=${placeholder}`, placeholder);
  }
});

test('URL credentials are masked in canonical redaction while keeping references and ssh users readable', () => {
  const pw = mixed(16, 13);
  const tok = `x${mixed(24, 11)}`;
  assert.equal(
    redact(`connect postgres://app:${pw}@db.internal:5432/prod`).text,
    `connect postgres://app:${marker('url_credentials')}@db.internal:5432/prod`,
  );
  assert.equal(
    redact(`redis://:${pw}@cache.internal/0`).text,
    `redis://:${marker('url_credentials')}@cache.internal/0`,
  );
  assert.equal(
    redact(`git clone https://${tok}@git.internal/org/repo.git`).text,
    `git clone https://${marker('url_credentials')}@git.internal/org/repo.git`,
  );
  // Idempotent on re-redaction.
  const once = redact(`postgres://app:${pw}@db.internal/prod`);
  assert.equal(redact(once.text).count, 0);

  // Ordinary SSH usernames and placeholder/reference credentials survive.
  for (const safe of [
    'git clone ssh://git@github.com/org/repo.git',
    'postgres://app:$DB_PASSWORD@localhost/prod',
    'postgres://app:****@localhost/prod',
  ]) {
    assert.equal(redact(safe).text, safe, safe);
  }
});

// Shapes of more provider tokens, built from parts like FAKE above.
const hex = (length, seed = 7) => {
  let out = '';
  for (let i = 0; i < length; i += 1) out += '0123456789abcdef'[(i * seed + 5) % 16];
  return out;
};
const MORE = {
  sendgrid: ['S', 'G.', mixed(22, 5), '.', mixed(43, 11)].join(''),
  digitalocean: ['do', 'p_v1_', hex(64)].join(''),
  shopify: ['shp', 'at_', hex(32, 3)].join(''),
  pypi: ['py', 'pi-', 'AgEIcHlwaS5vcmc', mixed(60, 13)].join(''),
  vault: ['hv', 's.', mixed(90, 19)].join(''),
  telegram: ['7123456789', ':A', mixed(34, 23)].join(''),
  discord: ['https://discord.com/api/', 'webhooks/', '123456789012345678/', mixed(68, 29)].join(''),
  googleOauth: ['ya', '29.', mixed(80, 31)].join(''),
};

test('more provider token formats are masked with their type', () => {
  const cases = [
    [MORE.sendgrid, 'sendgrid_key'],
    [MORE.digitalocean, 'digitalocean_token'],
    [MORE.shopify, 'shopify_token'],
    [MORE.pypi, 'pypi_token'],
    [MORE.vault, 'vault_token'],
    [MORE.telegram, 'telegram_bot_token'],
    [MORE.discord, 'discord_webhook'],
    [MORE.googleOauth, 'google_oauth_token'],
  ];
  for (const [secret, type] of cases) {
    const { text, counts } = redact(`printed ${secret} here`);
    assert.equal(text, `printed ${marker(type)} here`, type);
    assert.deepEqual(counts, { [type]: 1 }, type);
  }
  // Near misses keep their text: a Vault-like word with no digits, a short
  // Telegram-like pair, a SendGrid-like name with the wrong part lengths.
  for (const safe of ['hvs.configuration_management_notes', '12345:Abc', 'SG.short.parts', 'shpat_notakey']) {
    assert.equal(redact(safe).text, safe, safe);
  }
});

test('an Azure account key and a pre-signed URL signature are masked, the rest stays readable', () => {
  const accountKey = `${mixed(86, 7)}==`;
  const conn = `DefaultEndpointsProtocol=https;AccountName=demo;AccountKey=${accountKey};EndpointSuffix=core.windows.net`;
  assert.equal(redact(conn).text, conn.replace(accountKey, marker('azure_storage_key')));

  const sig = `${mixed(40, 11)}%2B${mixed(8, 3)}%3D`;
  const sas = `https://demo.blob.core.windows.net/c/report.csv?sv=2022-11-02&sp=r&se=2026-12-31&sig=${sig}`;
  assert.equal(redact(`curl "${sas}"`).text, `curl "${sas.replace(sig, marker('url_signature'))}"`);
  const s3sig = hex(64, 5);
  const s3 = `https://b.s3.amazonaws.com/k?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=900&X-Amz-Signature=${s3sig}`;
  assert.equal(redact(s3).text, s3.replace(s3sig, marker('url_signature')));
});

test('a secret-named flag followed by a space is masked like its = form', () => {
  const secret = mixed(32, 17);
  const password = 'Hunter2-winter!';
  const masked = [
    [`vault login --token ${secret}`, `vault login --token ${marker('secret')}`],
    [`cli --api-key ${secret} --verbose`, `cli --api-key ${marker('secret')} --verbose`],
    [`cli --api_key "${secret}"`, `cli --api_key "${marker('secret')}"`],
    [`deploy --github-token '${secret}'`, `deploy --github-token '${marker('secret')}'`],
    [`oauth --client-secret ${secret}`, `oauth --client-secret ${marker('secret')}`],
    [`psql-admin --password ${password} -h db`, `psql-admin --password ${marker('secret')} -h db`],
    // Inside a tool call's JSON arguments, with escaped quotes.
    [`{"cmd":"vault login --token \\"${secret}\\""}`, `{"cmd":"vault login --token \\"${marker('secret')}\\""}`],
  ];
  for (const [input, expected] of masked) {
    assert.equal(redact(input).text, expected, input);
    // The same value after `=` was already masked; both forms now agree.
    assert.equal(redact(input.replace(/(--[\w-]+) /, '$1=')).count, 1, input);
  }
  for (const safe of [
    'llm --max-tokens 4096 --temperature 0.2',
    `cli --token-limit ${secret}`,
    'docker login -u me --password-stdin registry.example.com',
    'cli --token $GITHUB_TOKEN',
    'cli --token ${GITHUB_TOKEN}',
    'cli --password-file ./secrets/db.txt',
    'cli --token ./token.txt',
    `pre--token ${secret}`,
    `cli --token\n${secret}`,
    'cli --password changeme',
    `cli --token ${marker('secret')}`,
    // A boolean flag is followed by another flag, not a value.
    'psql --password --username postgres',
    'pg_dump --no-password --host-name db.internal',
    'gcloud run deploy --token --allow-unauthenticated',
  ]) {
    assert.equal(redact(safe).text, safe, safe);
  }
});

test('a bearer token outside an Authorization header is masked; prose about bearer auth is not', () => {
  const token = mixed(40, 13);
  assert.equal(redact(`TOKEN="Bearer ${token}"`).text, `TOKEN="Bearer ${marker('authorization')}"`);
  assert.equal(redact(`curl -H "bearer ${token}" https://api.example.com`).text, `curl -H "bearer ${marker('authorization')}" https://api.example.com`);
  // An Authorization header is masked once, not twice.
  assert.deepEqual(redact(`Authorization: Bearer ${token}`).counts, { authorization: 1 });
  for (const safe of ['Use Bearer authentication for every request', 'Bearer tokenvaluewithoutdigits']) {
    assert.equal(redact(safe).text, safe, safe);
  }
});

test('the spaced-flag scanner stays linear on adversarial input', () => {
  const secret = mixed(28, 17);
  const payloads = [
    `${'--token '.repeat(40_000)}--token ${secret}`,
    `--token ${' '.repeat(200_000)}x --api-key ${secret}`,
    `${'-a-'.repeat(60_000)} --token ${secret}`,
    `${'--password-stdin '.repeat(20_000)}--token ${secret}`,
  ];
  const t0 = performance.now();
  for (const payload of payloads) {
    const res = redact(payload);
    assert.equal(res.text.includes(secret), false);
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 1000, `expected linear redaction, took ${elapsedMs.toFixed(1)}ms`);
});
