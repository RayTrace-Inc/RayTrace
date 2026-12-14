import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks Slack workflow trigger and Zapier catch webhook URLs in proxy and report', () => {
  const slackTrigger = 'curl -X POST https://hooks.slack.com/triggers/T01234567/8901234567/AbCdEf1234567890GhIjKlMn';
  assert.equal(redact(slackTrigger).text, 'curl -X POST [REDACTED:slack_webhook]');
  assert.equal(redactSecrets(slackTrigger).text, 'curl -X POST [REDACTED]');

  const zapier = 'curl -X POST https://hooks.zapier.com/hooks/catch/1234567/abcdef1234/';
  assert.equal(redact(zapier).text, 'curl -X POST [REDACTED:zapier_webhook]');
  assert.equal(redactSecrets(zapier).text, 'curl -X POST [REDACTED]');
});

test('redact preserves ordinary Slack and Zapier docs URLs', () => {
  const safe = 'echo https://hooks.slack.com/ https://zapier.com/hooks';
  assert.equal(redact(safe).text, safe);
  assert.equal(redactSecrets(safe).text, safe);
});
