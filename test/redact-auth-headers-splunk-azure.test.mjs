import test from 'node:test';
import assert from 'node:assert/strict';

import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('masks Authorization Api-Key/Splunk and Azure Ocp-Apim/x-functions-key headers in trace and report', () => {
  const cases = [
    [
      'Authorization: Api-Key 9f8e7d6c5b4a32109f8e7d6c5b4a',
      'Authorization: Api-Key [REDACTED:authorization]',
      'Authorization: Api-Key [REDACTED]',
    ],
    [
      'curl -H "Authorization: Splunk 9f8e7d6c-5b4a-3210-9f8e-7d6c5b4a3210" https://splunk.local',
      'curl -H "Authorization: Splunk [REDACTED:authorization]" https://splunk.local',
      'curl -H "Authorization: Splunk [REDACTED]" https://splunk.local',
    ],
    [
      'curl -H "Ocp-Apim-Subscription-Key: 9f8e7d6c5b4a32109f8e7d6c5b4a" https://api.azure.com',
      'curl -H "Ocp-Apim-Subscription-Key: [REDACTED:authorization]" https://api.azure.com',
      'curl -H "Ocp-Apim-Subscription-Key: [REDACTED]" https://api.azure.com',
    ],
    [
      'curl -H "x-functions-key: 9f8e7d6c5b4a32109f8e7d6c5b4a" https://fn.azurewebsites.net',
      'curl -H "x-functions-key: [REDACTED:authorization]" https://fn.azurewebsites.net',
      'curl -H "x-functions-key: [REDACTED]" https://fn.azurewebsites.net',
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

test('keeps prose and env references in auth headers readable', () => {
  const safe = [
    'const authorization = await getAuthorizationHeader(req);',
    'curl -H "Authorization: Splunk $SPLUNK_TOKEN" https://splunk.local',
    'curl -H "Ocp-Apim-Subscription-Key: $APIM_KEY" https://api.azure.com',
  ];

  for (const input of safe) {
    assert.equal(redact(input).text, input);
    assert.equal(redact(input).count, 0);
    assert.equal(redactSecrets(input).text, input);
    assert.equal(redactSecrets(input).count, 0);
  }
});
