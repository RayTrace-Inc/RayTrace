// A command reaches its target through a wrapper, and the wrapper broke the rule
// that knew where the secret was.
//
// The credential rules are anchored on the program that owns the flag -- `curl
// -u user:PASS`, `docker login --password-stdin`, `gh secret set --body`. Each of
// these hides that program behind a word the rule did not expect, so the secret
// went through both redactors untouched:
//
//   ssh prod curl -u admin:PASS          a host before the command
//   docker exec app curl -u admin:PASS   a container before the command
//   API_ENV=prod curl -u admin:PASS      a bare environment assignment
//   sudo echo PASS | docker login --password-stdin
//   gh -R owner/repo secret set K --body PASS

import test from 'node:test';
import assert from 'node:assert/strict';

import { redact } from './redact.mjs';
import { redactSecrets } from '../src/report.mjs';

const SECRET = 'Zq8Lm2Nx4Rt6Pw9';
const both = (command) => [redact(command).text, redactSecrets(command).text];
const leaks = (text) => text.includes(SECRET);

test('a wrapper before curl does not hide its credentials', () => {
  const commands = [
    `ssh prod curl -u admin:${SECRET} https://api.test`,
    `ssh deploy@prod curl -u admin:${SECRET} https://api.test`,
    `docker exec app curl -u admin:${SECRET} https://api.test`,
    `docker run --rm img curl -u admin:${SECRET} https://api.test`,
    `API_ENV=prod curl -u admin:${SECRET} https://api.test`,
    `sudo -E curl -u admin:${SECRET} https://api.test`,
    `nohup curl -u admin:${SECRET} https://api.test`,
  ];
  for (const command of commands) {
    for (const text of both(command)) assert.equal(leaks(text), false, `kept it: ${command} -> ${text}`);
  }
});

test('a pipeline into --password-stdin masks the source, even behind sudo', () => {
  for (const command of [
    `sudo echo ${SECRET} | docker login --password-stdin registry.io`,
    `sudo -E echo ${SECRET} | docker login -u me --password-stdin registry.io`,
    `echo ${SECRET} | docker login --password-stdin registry.io`,
  ]) {
    for (const text of both(command)) assert.equal(leaks(text), false, `kept it: ${command} -> ${text}`);
  }
});

test('gh takes its repo flag before the subcommand', () => {
  for (const command of [
    `gh -R owner/repo secret set MYKEY --body ${SECRET}`,
    `gh -R owner/repo secret set MYKEY --body=${SECRET}`,
    `gh --repo=owner/repo secret set MYKEY --body ${SECRET}`,
    `gh --repo owner/repo secret set MYKEY --body ${SECRET}`,
    `gh secret set MYKEY --body=${SECRET}`,
  ]) {
    for (const text of both(command)) assert.equal(leaks(text), false, `kept it: ${command} -> ${text}`);
  }
});

test('the wrappers do not make unrelated text a secret', () => {
  // The point of the guards: `--body` means a credential only for
  // `gh secret set`, and a plain command keeps its operands readable.
  for (const command of [
    'gh issue create --body "the secret is safe here"',
    'gh pr create --body "nothing sensitive in this body"',
    'ssh prod ls -la /var/log',
    'docker exec app ls /app',
    'sudo ls -la /root',
    'API_ENV=prod echo hello',
  ]) {
    for (const text of both(command)) assert.equal(text, command, `masked a non-secret: ${command} -> ${text}`);
  }
});

test('exec is a wrapper, and its -a NAME is not a user name', () => {
  // Review case. Adding bare `exec` to the wrapper list made the *next* word the
  // user name, so `exec -a myname curl …` read `myname` as a login and masked it:
  // on `main`, unchanged; with the rule, `exec -a [REDACTED:user] curl …`.
  // `exec -a` names the process; the operand after it is not a credential.
  for (const command of [
    `exec -a myname curl -u admin:${SECRET} https://api.test`,
    `exec -a myname curl --user admin:${SECRET} https://api.test`,
  ]) {
    for (const text of both(command)) {
      assert.equal(leaks(text), false, `kept the password: ${command} -> ${text}`);
      assert.match(text, /exec -a myname/, `changed the process name: ${command} -> ${text}`);
      assert.match(text, /admin/, `lost the user name: ${command} -> ${text}`);
    }
  }
});

test('a container runtime is not the shell builtin', () => {
  // `docker exec -a` does not exist, but if it ever matched, the rule must not
  // treat a container flag operand as a user name. The container form is listed
  // before bare `exec`, which is the ordering the wrapper list depends on.
  const command = `docker exec app curl -u admin:${SECRET} https://api.test`;
  for (const text of both(command)) {
    assert.equal(leaks(text), false, `kept it: ${command} -> ${text}`);
    assert.match(text, /docker exec app/);
  }
});

test('env keeps its own assignment loop', () => {
  // Review case. `env` lost its `{0,8}` assignment loop when the wrapper list
  // was rewritten, so each `A=1` used one of the four wrapper slots:
  //   main:        admin:[REDACTED]
  //   this branch: admin:S3cretPassw0rd
  const command = 'env A=1 B=2 C=3 D=4 curl -u admin:S3cretPassw0rd https://x.test';
  for (const text of both(command)) {
    assert.equal(text.includes('S3cretPassw0rd'), false, `kept it: ${command} -> ${text}`);
    assert.match(text, /env A=1 B=2 C=3 D=4/, `lost the env prefix: ${command} -> ${text}`);
  }
});

test('gh --body needs secret next to the subcommand, not anywhere', () => {
  // Review case. Without `adjacent`, `needs` matched any later word equal to
  // `secret`, so an issue labelled `secret` armed `--body`. The repo flag is
  // still skipped, so the `-R owner/repo secret set` form keeps working.
  for (const command of [
    'gh issue create --label secret --body release-notes-draft',
    'gh pr create --label secret --body nothing-sensitive-here',
  ]) {
    for (const text of both(command)) assert.equal(text, command, `masked a non-secret: ${command} -> ${text}`);
  }
  for (const command of [
    `gh -R owner/repo secret set MYKEY --body ${SECRET}`,
    `gh --repo owner/repo secret set MYKEY --body ${SECRET}`,
    `gh --repo=owner/repo secret set MYKEY --body ${SECRET}`,
    `gh -R owner/repo secret set MYKEY --body=${SECRET}`,
  ]) {
    for (const text of both(command)) assert.equal(text.includes(SECRET), false, `kept it: ${command} -> ${text}`);
  }
});

test('a long line of exec options stays linear', () => {
  // Review case. `-a` matched both `-a\s+\S{1,40}` and the generic
  // `-{1,2}[^\s]{1,40}` alternative, so every option could be split two ways and
  // the pattern backtracked exponentially: 138 characters took 36 s, and this
  // runs on every recorded command. Excluding a bare `-a` from the generic
  // alternative leaves one reading per option.
  const line = `exec${' -a'.repeat(44)} x`;
  const started = Date.now();
  redact(line);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 500, `took ${elapsed} ms on ${line.length} characters`);
});
