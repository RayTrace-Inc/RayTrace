import test from 'node:test';
import assert from 'node:assert/strict';

import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('masks pulumi --secret config, coveralls, gem --key, and fastlane basic auth in trace and report', () => {
  const cases = [
    [
      'pulumi config set dbPassword PulumiSecret9f8e7d6c5b4a --secret',
      'pulumi config set dbPassword [REDACTED:secret] --secret',
      'pulumi config set dbPassword [REDACTED] --secret',
    ],
    [
      'coveralls -t CoverallsSecret9f8e7d6c5b4a',
      'coveralls -t [REDACTED:secret]',
      'coveralls -t [REDACTED]',
    ],
    [
      'gem push pkg.gem --key GemSecret9f8e7d6c5b4a',
      'gem push pkg.gem --key [REDACTED:secret]',
      'gem push pkg.gem --key [REDACTED]',
    ],
    [
      'fastlane match --git_basic_authorization RmFzdGxhbmVTZWNyZXQ=',
      'fastlane match --git_basic_authorization [REDACTED:secret]',
      'fastlane match --git_basic_authorization [REDACTED]',
    ],
  ];

  for (const [input, expectedProxy, expectedReport] of cases) {
    const proxyRes = redact(input);
    assert.equal(proxyRes.text, expectedProxy);
    assert.equal(proxyRes.count, 1);

    const reportRes = redactSecrets(input);
    assert.equal(reportRes.text, expectedReport);
    assert.equal(reportRes.count, 1);
  }
});

test('preserves non-secret pulumi config, env references, and unrelated flags', () => {
  const safe = [
    'pulumi config set aws:region us-east-1',
    'pulumi config set dbPassword $PULUMI_DB_PASS --secret',
    'coveralls -t $COVERALLS_TOKEN',
    'gem push pkg.gem --key $RUBYGEMS_API_KEY',
    'fastlane match --git_basic_authorization $FASTLANE_BASIC_AUTH',
  ];

  for (const input of safe) {
    assert.equal(redact(input).text, input);
    assert.equal(redact(input).count, 0);
    assert.equal(redactSecrets(input).text, input);
    assert.equal(redactSecrets(input).count, 0);
  }
});
