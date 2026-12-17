import test from 'node:test';
import assert from 'node:assert/strict';

import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('masks ibmcloud, codecov, netlify, doppler, and circleci CLI credentials in trace and report', () => {
  const cases = [
    [
      'ibmcloud login -u deploy -p IbmSecretPassword123',
      'ibmcloud login -u deploy -p [REDACTED:secret]',
      'ibmcloud login -u deploy -p [REDACTED]',
    ],
    [
      'codecov upload-process -t CodecovSecret9f8e7d6c5b4a',
      'codecov upload-process -t [REDACTED:secret]',
      'codecov upload-process -t [REDACTED]',
    ],
    [
      'netlify login --auth NfySecret9f8e7d6c5b4a3210',
      'netlify login --auth [REDACTED:secret]',
      'netlify login --auth [REDACTED]',
    ],
    [
      'doppler configure set token --project api dp.st.prd.9f8e7d6c5b4a3210',
      'doppler configure set token --project api [REDACTED:secret]',
      'doppler configure set token --project api [REDACTED]',
    ],
    [
      'circleci token CciSecretToken9f8e7d6c5b4a',
      'circleci token [REDACTED:secret]',
      'circleci token [REDACTED]',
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

test('keeps non-login flags, env references, and non-token subcommands readable', () => {
  const safe = [
    'ibmcloud target -p 8080',
    'ibmcloud login -u deploy -p $IBM_PASSWORD',
    'codecov upload-process -t $CODECOV_TOKEN',
    'netlify login --auth $NETLIFY_AUTH_TOKEN',
    'doppler configure set project api',
    'doppler configure set token $DOPPLER_TOKEN',
    'circleci token $CIRCLE_TOKEN',
  ];

  for (const input of safe) {
    assert.equal(redact(input).text, input);
    assert.equal(redact(input).count, 0);
    assert.equal(redactSecrets(input).text, input);
    assert.equal(redactSecrets(input).count, 0);
  }
});
