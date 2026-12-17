import test from 'node:test';
import assert from 'node:assert/strict';

import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('masks gh variable set --body and -b consistently in trace and report', () => {
  const cases = [
    [
      'gh variable set API_ENDPOINT --body GhVarSecretValue123',
      'gh variable set API_ENDPOINT --body [REDACTED:secret]',
      'gh variable set API_ENDPOINT --body [REDACTED]',
    ],
    [
      'gh -R org/repo variable set API_ENDPOINT -b GhVarSecretValue123',
      'gh -R org/repo variable set API_ENDPOINT -b [REDACTED:secret]',
      'gh -R org/repo variable set API_ENDPOINT -b [REDACTED]',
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

test('keeps non-secret gh --body flags and env refs readable', () => {
  const safe = [
    'gh issue create --title "variable bug" --body "repro steps"',
    'gh variable set API_ENDPOINT --body $API_ENDPOINT',
  ];

  for (const input of safe) {
    assert.equal(redact(input).text, input);
    assert.equal(redact(input).count, 0);
  }
});
