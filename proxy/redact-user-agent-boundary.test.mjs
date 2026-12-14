import assert from 'node:assert/strict';
import test from 'node:test';

import { createRedactor } from './redact.mjs';

const PASS = ['S3cr3t', 'P4ss', '99'].join('');
const redact = (text) => createRedactor({}).redact(text);

test('curl --user-agent with colon-separated version is not redacted as --user', () => {
  const spaced = redact('curl --user-agent MyApp:1.0 https://example.com');
  assert.equal(spaced.text, 'curl --user-agent MyApp:1.0 https://example.com');
  assert.equal(spaced.count, 0);

  const joined = redact('curl --user-agent=MyApp:1.0 https://example.com');
  assert.equal(joined.text, 'curl --user-agent=MyApp:1.0 https://example.com');
  assert.equal(joined.count, 0);
});

test('curl --proxy-user-agent with colon-separated version is not redacted as --proxy-user', () => {
  const spaced = redact('curl --proxy-user-agent MyApp:1.0 https://example.com');
  assert.equal(spaced.text, 'curl --proxy-user-agent MyApp:1.0 https://example.com');
  assert.equal(spaced.count, 0);

  const joined = redact('curl --proxy-user-agent=MyApp:1.0 https://example.com');
  assert.equal(joined.text, 'curl --proxy-user-agent=MyApp:1.0 https://example.com');
  assert.equal(joined.count, 0);
});

test('curl --user, --proxy-user, -u, and -U still redact credentials', () => {
  for (const cmd of [
    `curl --user=alice:${PASS} https://example.com`,
    `curl --user alice:${PASS} https://example.com`,
    `curl --proxy-user=alice:${PASS} https://example.com`,
    `curl --proxy-user alice:${PASS} https://example.com`,
    `curl -ualice:${PASS} https://example.com`,
    `curl -Ualice:${PASS} https://example.com`,
  ]) {
    const res = redact(cmd);
    assert.equal(res.text.includes(PASS), false, cmd);
    assert.match(res.text, /\[REDACTED:authorization\]/, cmd);
    assert.equal(res.count, 1, cmd);
  }
});
