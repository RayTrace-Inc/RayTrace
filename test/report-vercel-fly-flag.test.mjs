import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks -t token flag on vercel and flyctl in proxy and report', () => {
  const vercelCmd = 'vercel deploy -t custom_vercel_token_1234 --prod';
  assert.equal(redact(vercelCmd).text, 'vercel deploy -t [REDACTED:secret] --prod');
  assert.equal(redactSecrets(vercelCmd).text, 'vercel deploy -t [REDACTED] --prod');

  const flyctlCmd = 'flyctl deploy -t custom_fly_token_1234 --remote-only';
  assert.equal(redact(flyctlCmd).text, 'flyctl deploy -t [REDACTED:secret] --remote-only');
  assert.equal(redactSecrets(flyctlCmd).text, 'flyctl deploy -t [REDACTED] --remote-only');
});

test('redact preserves Concourse fly -t target, env refs, and -t on unrelated CLIs', () => {
  const concourse = 'fly -t production set-pipeline -p app -c ci.yml';
  assert.equal(redact(concourse).text, concourse);
  assert.equal(redactSecrets(concourse).text, concourse);

  const vercelEnv = 'vercel deploy -t $VERCEL_TOKEN';
  assert.equal(redact(vercelEnv).text, vercelEnv);
  assert.equal(redactSecrets(vercelEnv).text, vercelEnv);

  const unrelated = 'pytest -t smoke_tag tests/';
  assert.equal(redact(unrelated).text, unrelated);
  assert.equal(redactSecrets(unrelated).text, unrelated);
});
