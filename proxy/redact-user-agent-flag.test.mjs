// Long flags `--user` and `--proxy-user` must only match at flag boundaries,
// not prefixes of other flags like `--user-agent=MyApp:1.0`.

import test from 'node:test';
import assert from 'node:assert/strict';

import { redact } from './redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('curl --user-agent and --proxy-user-agent with colons stay readable in both redactors', () => {
  for (const cmd of [
    'curl --user-agent=MyApp:1.0 https://example.com',
    'curl --user-agent MyApp:1.0 https://example.com',
    'curl --proxy-user-agent=MyApp:1.0 https://example.com',
    'curl --user-agent="MyApp:1.0" https://example.com',
  ]) {
    assert.equal(redact(cmd).text, cmd, `proxy over-redacted: ${cmd}`);
    assert.equal(redactSecrets(cmd).text, cmd, `report over-redacted: ${cmd}`);
  }
});

test('real --user, -u, --proxy-user, and -U basic auth credentials stay masked', () => {
  for (const [cmd, secret] of [
    ['curl --user alice:s3cr3t https://example.com', 's3cr3t'],
    ['curl --user=alice:s3cr3t https://example.com', 's3cr3t'],
    ['curl -ualice:s3cr3t https://example.com', 's3cr3t'],
    ['curl --proxy-user=bob:p4ssw0rd https://example.com', 'p4ssw0rd'],
    ['curl -Ubob:p4ssw0rd https://example.com', 'p4ssw0rd'],
  ]) {
    const proxyOut = redact(cmd).text;
    const reportOut = redactSecrets(cmd).text;
    assert.equal(proxyOut.includes(secret), false, `proxy leaked: ${cmd}`);
    assert.equal(reportOut.includes(secret), false, `report leaked: ${cmd}`);
  }
});
