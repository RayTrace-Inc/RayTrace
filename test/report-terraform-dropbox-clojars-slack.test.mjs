import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks Terraform Cloud, Dropbox, Clojars, and Slack xoxe config tokens', () => {
  const tf = 'echo ' + 'a'.repeat(14) + '.atlasv1.' + 'b'.repeat(64);
  assert.equal(redact(tf).text, 'echo [REDACTED:terraform_cloud_token]');
  assert.equal(redactSecrets(tf).text, 'echo [REDACTED]');

  const slack = 'echo ' + ['xoxe', 'xoxp'].join('.') + '-1-' + 'c'.repeat(48);
  assert.equal(redact(slack).text, 'echo [REDACTED:slack_token]');
  assert.equal(redactSecrets(slack).text, 'echo [REDACTED]');

  const dropbox = 'echo sl.' + 'd'.repeat(96);
  assert.equal(redact(dropbox).text, 'echo [REDACTED:dropbox_token]');
  assert.equal(redactSecrets(dropbox).text, 'echo [REDACTED]');

  const clojars = 'echo CLOJARS_' + 'a'.repeat(60);
  assert.equal(redact(clojars).text, 'echo [REDACTED:clojars_token]');
  assert.equal(redactSecrets(clojars).text, 'echo [REDACTED]');
});

test('redact preserves short identifiers sharing prefixes', () => {
  const safe = 'echo sl.short CLOJARS_short xoxe-short demo.atlasv1.short';
  assert.equal(redact(safe).text, safe);
  assert.equal(redactSecrets(safe).text, safe);
});

test('redact masks current Dropbox sl.u. short-lived tokens in proxy and report', () => {
  const dropboxU = 'echo sl.u.' + 'd'.repeat(96);
  assert.equal(redact(dropboxU).text, 'echo [REDACTED:dropbox_token]');
  assert.equal(redactSecrets(dropboxU).text, 'echo [REDACTED]');
});
