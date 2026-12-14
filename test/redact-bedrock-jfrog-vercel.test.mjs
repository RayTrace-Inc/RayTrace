import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks AWS Bedrock, JFrog reference, and Vercel integration tokens in proxy and report', () => {
  const bedrock = 'echo ABSK' + 'AbCdEf1234567890+/'.repeat(3) + '==';
  assert.equal(redact(bedrock).text, 'echo [REDACTED:aws_bedrock_key]');
  assert.equal(redactSecrets(bedrock).text, 'echo [REDACTED]');

  const jfrog = 'echo cmVmdGtuOjAxOj' + 'AbCdEf1234567890'.repeat(3);
  assert.equal(redact(jfrog).text, 'echo [REDACTED:jfrog_reference_token]');
  assert.equal(redactSecrets(jfrog).text, 'echo [REDACTED]');

  const vercelInt = 'echo vck_' + 'AbCdEf1234567890'.repeat(3);
  assert.equal(redact(vercelInt).text, 'echo [REDACTED:vercel_integration_token]');
  assert.equal(redactSecrets(vercelInt).text, 'echo [REDACTED]');
});

test('redact preserves short identifiers sharing prefixes', () => {
  const safe = 'echo ABSKshort cmVmdGtuOjAxOjshort vck_short';
  assert.equal(redact(safe).text, safe);
  assert.equal(redactSecrets(safe).text, safe);
});
