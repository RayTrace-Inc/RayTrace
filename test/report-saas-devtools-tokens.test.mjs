import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks Atlassian, Figma, Pinecone, Render, and Netlify tokens in proxy and report', () => {
  const atlassian = 'echo ATATT3xFfGF0' + 'a'.repeat(40);
  assert.equal(redact(atlassian).text, 'echo [REDACTED:atlassian_token]');
  assert.equal(redactSecrets(atlassian).text, 'echo [REDACTED]');

  const figma = 'echo figd_' + 'b'.repeat(40);
  assert.equal(redact(figma).text, 'echo [REDACTED:figma_token]');
  assert.equal(redactSecrets(figma).text, 'echo [REDACTED]');

  const pinecone = 'echo pcsk_' + 'c'.repeat(40);
  assert.equal(redact(pinecone).text, 'echo [REDACTED:pinecone_api_key]');
  assert.equal(redactSecrets(pinecone).text, 'echo [REDACTED]');

  const render = 'echo rnd_' + 'd'.repeat(28);
  assert.equal(redact(render).text, 'echo [REDACTED:render_api_key]');
  assert.equal(redactSecrets(render).text, 'echo [REDACTED]');

  const netlify = 'echo nfp_' + 'e'.repeat(40);
  assert.equal(redact(netlify).text, 'echo [REDACTED:netlify_token]');
  assert.equal(redactSecrets(netlify).text, 'echo [REDACTED]');
});

test('redact preserves short identifiers sharing those prefixes', () => {
  const safe = 'echo figd_demo pcsk_demo rnd_demo nfp_demo';
  assert.equal(redact(safe).text, safe);
  assert.equal(redactSecrets(safe).text, safe);
});
