// Slack `xoxc-`/`xoxd-`, Bitbucket `ATCTT3xFfGN0`, and Heroku `HRKU-` tokens
// must be masked in both `proxy/redact.mjs` and `src/report.mjs`.

import test from 'node:test';
import assert from 'node:assert/strict';

import { redact } from './redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('masks Slack xoxc/xoxd, Bitbucket ATCTT3xFfGN0, and Heroku HRKU- tokens in proxy and report', () => {
  for (const [token, expectedType] of [
    ['xoxc-1234567890123-1234567890123-1234567890123-0123456789abcdef0123456789abcdef', 'slack_token'],
    ['xoxd-abcdefghij%2Bklmnopqrstuvwxyz0123456789ABCDEFG', 'slack_token'],
    ['ATCTT3xFfGN0aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789abcd', 'bitbucket_token'],
    ['HRKU-AA11223344-5566-7788-99aa-bbccddeeff00', 'heroku_token'],
  ]) {
    const line = `export TOKEN=${token}`;
    const proxyRes = redact(line);
    assert.equal(proxyRes.text, `export TOKEN=[REDACTED:${expectedType}]`);
    const reportRes = redactSecrets(line);
    assert.equal(reportRes.text, 'export TOKEN=[REDACTED]');
  }
});

test('short or non-token prefixes stay readable', () => {
  for (const ok of ['xoxc-short', 'ATCTT3xFfGN0short', 'HRKU-12345']) {
    assert.equal(redact(ok).text, ok);
    assert.equal(redactSecrets(ok).text, ok);
  }
});
