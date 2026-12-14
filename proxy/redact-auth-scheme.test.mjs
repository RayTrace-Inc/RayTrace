// `Authorization: <scheme> <credentials>` is not only Bearer and Basic.
//
// The header value was matched with a fixed list -- Bearer, Basic, Token, Bot --
// so every other vendor scheme was left readable: `SSWS` (Okta), `ApiKey`,
// `AWS4-HMAC-SHA256`. The value class also had no `:`, so a credential that holds
// one was cut at the colon: `Authorization: Bearer key123:SECRET` kept SECRET.
//
// httpie's `-a` was the same shape in a different place. The rule required a
// `user:` prefix, so `http -A bearer -a SECRET` -- a bare token, which is what
// httpie documents -- matched nothing.

import test from 'node:test';
import assert from 'node:assert/strict';

import { redact, redactValue } from './redact.mjs';
import { redactSecrets } from '../src/report.mjs';

const SECRET = 'Zq8Lm2Nx4Rt6Pw9';
const both = (command) => [redact(command).text, redactSecrets(command).text];
const leaks = (text) => text.includes(SECRET);

test('any authorization scheme masks its credentials', () => {
  const commands = [
    `curl -H "Authorization: SSWS ${SECRET}" https://api.test`,        // Okta
    `curl -H "Authorization: ApiKey ${SECRET}" https://api.test`,
    `curl -H "Authorization: AWS4-HMAC-SHA256 ${SECRET}" https://api.test`,
    `curl -H "Authorization: Token ${SECRET}" https://api.test`,
    `curl -H 'Authorization=Bearer ${SECRET}' https://api.test`,
  ];
  for (const command of commands) {
    for (const text of both(command)) assert.equal(leaks(text), false, `kept it: ${command} -> ${text}`);
  }
});

test('a credential containing a colon is masked whole', () => {
  for (const command of [
    `curl -H "Authorization: Bearer key123:${SECRET}" https://api.test`,
    `curl -H "Authorization: Basic ${SECRET}:more" https://api.test`,
  ]) {
    for (const text of both(command)) assert.equal(leaks(text), false, `kept it: ${command} -> ${text}`);
  }
});

test('prose and other headers stay readable', () => {
  // Requiring a scheme is what keeps prose out; the value class alone would mask
  // the first long word after any colon.
  for (const command of [
    'Authorization: required for this endpoint',
    'Authorization: none',
    'curl -H "Accept: application/json" https://api.test',
    'curl -H "Content-Type: text/plain" https://api.test',
  ]) {
    for (const text of both(command)) assert.equal(text, command, `masked a non-secret: ${command} -> ${text}`);
  }
});

test('httpie bare-token auth masks the operand', () => {
  for (const command of [
    `http -a ${SECRET} POST https://api.test`,
    `http --auth ${SECRET} GET https://api.test`,
    `http -A bearer -a ${SECRET} POST https://api.test`,
  ]) {
    for (const text of both(command)) assert.equal(leaks(text), false, `kept it: ${command} -> ${text}`);
  }
});

test('httpie keeps its user name and its plain operands', () => {
  const [proxy, report] = both(`http -a me:secret12346 GET https://api.test`);
  assert.match(proxy, /me:\[REDACTED/);
  assert.match(report, /me:\[REDACTED/);
  // A bare operand that is not a credential stays, so `http -a login POST` is
  // still readable evidence of what the agent asked for.
  for (const command of ['http -a login POST https://api.test', 'http -a scratch GET https://api.test']) {
    for (const text of both(command)) assert.equal(text, command, `masked a non-secret: ${command} -> ${text}`);
  }
});

test('source code and prose are not authorization headers', () => {
  // Review case. Accepting *any* word as a scheme made the rule run over stored
  // source and prose, which is what RayTrace holds most of:
  //
  //   const authorization = await getAuthorizationHeader(req);
  //   authorization = new AuthorizationConfig({});
  //
  // both read as `scheme` + `credential` to an any-word rule, and the original
  // text was lost. The scheme is a list again, and the header name has to stand
  // on its own -- `getAuthorization` is not `Authorization`.
  for (const command of [
    'const authorization = await getAuthorizationHeader(req);',
    'const authorization = request.headers.authorization;',
    'authorization = new AuthorizationConfig({});',
    'authorization: Bearer, next',
    'Authorization: required for this endpoint',
    'Authorization: none',
  ]) {
    for (const text of both(command)) assert.equal(text, command, `masked a non-secret: ${command} -> ${text}`);
  }
});

test('the vendor schemes the list carries still mask', () => {
  // The reviewer's four: SSWS, ApiKey, AWS4-HMAC-SHA256, plus the ones the
  // original fixed list had. Each is a scheme a real vendor sends.
  for (const [scheme, value] of [
    ['SSWS', 'zzzz9Yq8Lm2Nx4Rt'],
    ['ApiKey', 'zzzz9Yq8Lm2Nx4Rt'],
    ['AWS4-HMAC-SHA256', 'zzzz9Yq8Lm2Nx4Rt'],
    ['Digest', 'username="a", response="b"'],
    ['Negotiate', 'YIIC7AYKKoZIIC7AYKKoZ'],
  ]) {
    const command = `curl -H "Authorization: ${scheme} ${value}" https://api.test`;
    for (const text of both(command)) {
      assert.equal(text.includes(value), false, `kept it: ${command} -> ${text}`);
      assert.match(text, new RegExp(scheme), `lost the scheme: ${command} -> ${text}`);
    }
  }
});

test('a variable named authorization is still a credential', () => {
  // Review case. The lookbehind excluded `$`, so `$authorization = "Bearer …"`
  // -- PHP and shell, and masked on `main` -- came back in the clear. With an
  // explicit scheme list the exclusion is not needed: an assignment to
  // `new AuthorizationService(...)` matches no scheme anyway.
  for (const command of [
    `$authorization = "Bearer 9f8e7d6c5b4a39281706abcdef123456";`,
    '$Authorization = "Token abcdefghijkl"',
  ]) {
    for (const text of both(command)) {
      const leaked = /9f8e7d6c5b4a39281706abcdef123456|abcdefghijkl/.test(text);
      assert.equal(leaked, false, `kept it: ${command} -> ${text}`);
    }
  }
});

test('the keyed path masks the core schemes unconditionally', () => {
  // Review case. Gating every scheme behind `looksLikeSecretValue` returned
  // these raw; `main` masks all four. A value under a key named `authorization`
  // is a credential whatever it looks like.
  for (const value of ['Bearer abc12345', 'Token aaaabbbbcccc', 'Bearer test-token', 'Bearer secret-api-key']) {
    const redacted = redactValue({ authorization: value });
    assert.equal(redacted.value.authorization.includes(value.split(' ')[1]), false,
      `kept it: ${value} -> ${JSON.stringify(redacted.value)}`);
    assert.match(redacted.value.authorization, /Bearer|Token/, `lost the scheme: ${value}`);
  }
});

test('source code with an explicit scheme list stays readable', () => {
  // The four lines from the review, all of which the any-word version masked.
  for (const command of [
    'const authorization = await getAuthorization(req);',
    'authorization = new AuthorizationService(config)',
    'headers.authorization = await this.tokenProvider()',
    'Authorization: requires administrator access',
  ]) {
    for (const text of both(command)) assert.equal(text, command, `masked a non-secret: ${command} -> ${text}`);
  }
});
