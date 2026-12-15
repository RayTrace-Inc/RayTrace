// `curl`/`wget` basic-auth scoping for `-u`/`-U`/`--user`/`--proxy-user` must
// reset at shell command separators (`&&`, `;`, `|`, `&`), so `docker run -u
// 1000:1000` on the same line is not redacted as a password.

import test from 'node:test';
import assert from 'node:assert/strict';

import { redact } from './redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('curl/wget on an earlier command does not cause docker -u uid:gid to be redacted', () => {
  for (const cmd of [
    'curl https://example.com && docker run -u 1000:1000 alpine',
    'curl -s https://a.test; docker exec -u root:root web id',
    'wget -q https://a.test | docker run -i -u 1000:1000 alpine',
    'curl https://a.test & docker run -u 1000:1000 alpine',
  ]) {
    assert.equal(redact(cmd).text, cmd, `proxy over-redacted: ${cmd}`);
    assert.equal(redactSecrets(cmd).text, cmd, `report over-redacted: ${cmd}`);
  }
});

test('curl -u credentials after a chained command or with quoted semicolons stay masked', () => {
  const mixed = 'docker run -u 1000:1000 alpine && curl -u alice:s3cr3t https://b.test';
  const proxyMixed = redact(mixed).text;
  const reportMixed = redactSecrets(mixed).text;
  assert.equal(proxyMixed.includes('1000:1000'), true);
  assert.equal(proxyMixed.includes('s3cr3t'), false);
  assert.equal(reportMixed.includes('1000:1000'), true);
  assert.equal(reportMixed.includes('s3cr3t'), false);

  const quotedSemi = 'curl -H "Accept: a;b" -u alice:s3cr3t https://b.test';
  assert.equal(redact(quotedSemi).text.includes('s3cr3t'), false);
  assert.equal(redactSecrets(quotedSemi).text.includes('s3cr3t'), false);
});

test('curl -u after redirects, URL &, headers with ;, parens, |, or $() stays masked', () => {
  for (const cmd of [
    'curl -s 2>&1 -u admin:s3cr3t99 http://x',
    'curl http://x/?a=1&b=2 -u admin:s3cr3t99',
    'curl -H Content-Type: application/json; charset=utf-8 -u admin:s3cr3t99 http://x',
    'curl -A Mozilla/5.0 (X11; Linux) -u admin:s3cr3t99 http://x',
    'curl -d a|b -u admin:s3cr3t99 http://x',
    'curl $(echo a; echo b) -u admin:s3cr3t99',
    'docker exec api curl -s -u admin:pw9xQ2 http://x',
    'docker run --rm curlimages/curl -s -u admin:pw9xQ2 http://x',
    'podman exec web wget -q --user admin:pw9xQ2 http://x',
  ]) {
    const secret = cmd.includes('pw9xQ2') ? 'pw9xQ2' : 's3cr3t99';
    assert.equal(redact(cmd).text.includes(secret), false, `proxy leaked: ${cmd}`);
    assert.equal(redactSecrets(cmd).text.includes(secret), false, `report leaked: ${cmd}`);
  }
});
