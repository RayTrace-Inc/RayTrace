import test from 'node:test';
import assert from 'node:assert/strict';

import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('masks composer, nuget, snyk, and b2 positional login secrets in trace and report', () => {
  const cases = [
    [
      'composer config --global http-basic.repo.example.com deploy cmp_9f8e7d6c5b4a3210',
      'composer config --global http-basic.repo.example.com deploy [REDACTED:secret]',
      'composer config --global http-basic.repo.example.com deploy [REDACTED]',
    ],
    [
      'composer config --working-dir app bearer.repo.example.com cmp_bearer_9f8e7d6c5b4a',
      'composer config --working-dir app bearer.repo.example.com [REDACTED:secret]',
      'composer config --working-dir app bearer.repo.example.com [REDACTED]',
    ],
    [
      'nuget setApiKey oy2a1b2c3d4e5f6g7h8i9j0k1l2m3n4o -Source https://api.nuget.org/v3/index.json',
      'nuget setApiKey [REDACTED:secret] -Source https://api.nuget.org/v3/index.json',
      'nuget setApiKey [REDACTED] -Source https://api.nuget.org/v3/index.json',
    ],
    [
      'nuget.exe setapikey -Source https://pkgs.dev.azure.com/org/_packaging/feed/nuget/v3/index.json oy2z9y8x7w6v5u4t3s2r1q0p',
      'nuget.exe setapikey -Source https://pkgs.dev.azure.com/org/_packaging/feed/nuget/v3/index.json [REDACTED:secret]',
      'nuget.exe setapikey -Source https://pkgs.dev.azure.com/org/_packaging/feed/nuget/v3/index.json [REDACTED]',
    ],
    [
      'snyk auth snk_9f8e7d6c5b4a3210',
      'snyk auth [REDACTED:secret]',
      'snyk auth [REDACTED]',
    ],
    [
      'b2 authorize-account keyId123456 appKey9f8e7d6c5b4a3210',
      'b2 authorize-account keyId123456 [REDACTED:secret]',
      'b2 authorize-account keyId123456 [REDACTED]',
    ],
    [
      'b2 account authorize --profile prod keyId123456 appKey9f8e7d6c5b4a3210',
      'b2 account authorize --profile prod keyId123456 [REDACTED:secret]',
      'b2 account authorize --profile prod keyId123456 [REDACTED]',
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

test('does not mask env references, non-secret flags, or subcommands without credentials', () => {
  const safe = [
    'composer config --unset http-basic.repo.example.com',
    'composer config http-basic.repo.example.com deploy $COMPOSER_PASS',
    'nuget setApiKey $NUGET_API_KEY',
    'snyk auth',
    'snyk auth --auth-type oauth',
    'b2 authorize-account',
    'b2 authorize-account keyId123456 $B2_APP_KEY',
  ];

  for (const input of safe) {
    assert.equal(redact(input).text, input);
    assert.equal(redact(input).count, 0);
    assert.equal(redactSecrets(input).text, input);
    assert.equal(redactSecrets(input).count, 0);
  }
});
