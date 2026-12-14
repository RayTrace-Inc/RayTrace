// An argv array is a command line spelled as elements.
//
// `redactValue` walked the array and scanned each element as its own string, so
// a flag and the secret it takes were two unrelated values:
//
//   ["docker", "login", "-u", "deploy", "-p", SECRET]
//                                        ^^^   ^^^^^^
//
// Nothing matched, and the secret reached the evidence db, the FTS index, every
// JSON/HTML/Markdown/dataset export and the cloud upload untouched. The same
// shape arrives from `redis-cli -a`, `mysql -p`, `sshpass -p` and every other
// flag whose value is the next argument.
//
// The report had the same gap: `String(array)` joins with commas, so it printed
// `docker,login,-u,deploy,-pSECRET` with the secret still in it.

import test from 'node:test';
import assert from 'node:assert/strict';

import { redactValue } from './redact.mjs';
import { redactArgv } from '../src/report.mjs';

const SECRET = 'Zq8Lm2Nx4Rt6Pw9';

const LEAKING = [
  ['docker', 'login', '-u', 'deploy', '-p', SECRET],
  ['redis-cli', '-a', SECRET, 'PING'],
  ['mysql', '-u', 'root', '-p' + SECRET],
  ['sshpass', '-p', SECRET, 'ssh', 'host'],
  ['curl', '-u', 'admin:' + SECRET, 'https://example.test'],
];

const leaky = (value) => JSON.stringify(value).includes(SECRET);

test('an argv array is redacted as the command it spells', () => {
  for (const argv of LEAKING) {
    const { value, count } = redactValue(argv);
    assert.equal(leaky(value), false, `proxy kept the secret in ${JSON.stringify(argv)}`);
    assert.ok(count > 0, `proxy counted nothing for ${JSON.stringify(argv)}`);
    assert.equal(value.length, argv.length, 'the element count changed');
  }
});

test('the report masks an argv array too, and keeps it an array', () => {
  for (const argv of LEAKING) {
    const { text, count } = redactArgv(argv);
    assert.equal(Array.isArray(text), true, 'report no longer returns an array');
    assert.equal(text.length, argv.length, 'the element count changed');
    assert.equal(leaky(text), false, `report kept the secret in ${JSON.stringify(argv)}`);
    assert.ok(count > 0, `report counted nothing for ${JSON.stringify(argv)}`);
  }
});

test('the mask lands on the value, not on the flag', () => {
  const { value } = redactValue(['docker', 'login', '-p', SECRET]);
  assert.deepEqual(value.slice(0, 3), ['docker', 'login', '-p']);
  assert.match(String(value[3]), /REDACTED/);

  const glued = redactValue(['mysql', '-u', 'root', '-p' + SECRET]).value;
  assert.match(String(glued[3]), /^-p\[REDACTED/);
});

test('an argv with nothing secret is unchanged', () => {
  for (const argv of [['ls', '-la'], ['git', 'status'], ['npm', 'run', 'build']]) {
    assert.deepEqual(redactValue(argv).value, argv);
    assert.deepEqual(redactArgv(argv).text, argv);
    assert.equal(redactValue(argv).count, 0);
    assert.equal(redactArgv(argv).count, 0);
  }
});

test('an argument that holds a space is left to the per-element scan', () => {
  // Joining with single spaces cannot tell where that argument began once it is
  // masked, so the array is split back only when the boundaries line up. This
  // one does not, and must not be corrupted.
  const argv = ['git', 'commit', '-m', 'a message with spaces'];
  assert.deepEqual(redactValue(argv).value, argv);
  assert.deepEqual(redactArgv(argv).text, argv);
});

test('a mixed array keeps its non-string elements', () => {
  const argv = ['sh', '-c', 'echo hi', 42, null];
  const { value } = redactValue(argv);
  assert.equal(value.length, 5);
  assert.equal(value[3], 42);
  assert.equal(value[4], null);
});

test('an element that holds a whole command is still scanned', () => {
  // Review case. Reading the array as one joined line is what sees `-p SECRET`
  // as a flag and its value, but joining flattens an element's own structure:
  // the element below is a complete command, and the joined line has no boundary
  // to stop at. The element scan has to run as well.
  // `sh -c "curl -u admin:PASS url"` is one element holding a whole command.
  const argv = ['sh', '-c', `curl -u admin:${SECRET} https://api.test`, 'prod'];
  const { value } = redactValue(argv);
  assert.equal(JSON.stringify(value).includes(SECRET), false, `kept it: ${JSON.stringify(value)}`);
  // The shape is the caller's: same count, same positions, other elements intact.
  assert.equal(value.length, argv.length);
  assert.equal(value[0], 'sh');
  assert.equal(value[3], 'prod');
  assert.match(value[2], /curl -u admin/, 'the command inside the element was lost');
  assert.match(value[2], /admin/);
});

test('a secret inside an element survives the joined split', () => {
  // The split only lands on the original count when no argument held a space.
  // When it does not, the per-element scan is the one that has to catch this.
  for (const argv of [
    ['kubectl', 'create', 'secret', 'generic', 'db', `--from-literal=password=${SECRET}`],
    ['docker', 'run', '-e', `DB_PASSWORD=${SECRET}`, 'app'],
  ]) {
    const { value } = redactValue(argv);
    assert.equal(JSON.stringify(value).includes(SECRET), false, `kept it: ${JSON.stringify(value)}`);
    assert.equal(value.length, argv.length, 'the array shape changed');
  }
});

test('an element the join did not change keeps the keyed rules', () => {
  // Review case. When the joined line masks anything, every element used to be
  // taken from the join -- which skips `walk`, and `walk` is what carries the
  // parent key that `{ password: [...] }` relies on:
  //
  //   main:        ["--token", "[REDACTED:github_token]", "[REDACTED:secret]"]
  //   this branch: ["--token", "[REDACTED:github_token]", "Zq8Lm2Nx4Rt6Vw1y"]
  //
  // Only an element the join changed comes from the join now.
  const token = 'ghp_9f8e7d6c5b4a39281706abcdef123456';
  const { value } = redactValue({ password: ['--token', token, SECRET] });
  assert.equal(JSON.stringify(value).includes(SECRET), false, `kept it: ${JSON.stringify(value)}`);
  assert.equal(value.password.length, 3);
  assert.equal(value.password[0], '--token');
});

test('the redaction counts are not inflated by the joined read', () => {
  // Review case. `masked.counts` covers the whole array, so merging it inside
  // the element loop added it once per changed element: two tokens reported
  // `github_token: 4`. These counts are shown as evidence.
  const token = 'ghp_9f8e7d6c5b4a39281706abcdef123456';
  const both = redactValue(['--token', token, '--token', token]);
  assert.equal(both.count, 2, `inflated: ${JSON.stringify(both.counts)}`);
  assert.equal(both.count, 2);
});
