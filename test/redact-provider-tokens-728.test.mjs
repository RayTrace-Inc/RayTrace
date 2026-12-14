// #728: fixed-prefix provider tokens are masked in the trace and in `raytrace report`.
// Every token is a fake built at run time, so no real-looking secret sits in the source.
import test from 'node:test';
import assert from 'node:assert/strict';

import * as redactModule from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

const alnum = (n) => 'Q7wE2rT9yU4iO1pA6sD3fG8hJ5kL0zX2cV7bN4mM'.repeat(8).slice(0, n);
const hex = (n) => '9f3a1c7e5b2d4f608a1e3c5b7d9f2a4c'.repeat(8).slice(0, n);
const lower = (n) => 'q7we2rt9yu4io1pa6sd3fg8hj5kl0zx2cv7bn4mm'.repeat(4).slice(0, n);
const upper = (n) => 'Q7WE2RT9YU4IO1PA6SD3FG8HJ5KL0ZX2CV7BN4MM'.repeat(4).slice(0, n);
const p = (...parts) => parts.join('');

const TOKENS = [
  ['docker_hub_token', p('dckr_', 'pat_', alnum(27))],
  ['docker_hub_token', p('dckr_', 'oat_', alnum(30))],
  ['gitlab_token', p('gl', 'rt-', alnum(20))],
  ['gitlab_token', p('gl', 'dt-', alnum(20))],
  ['gitlab_token', p('gl', 'cbt-', '64_', alnum(20))],
  ['gitlab_token', p('gl', 'ptt-', hex(40))],
  ['gitlab_token', p('gl', 'oas-', hex(64))],
  ['posthog_key', p('phx', '_', alnum(43))],
  ['sonarqube_token', p('sq', 'p_', hex(40))],
  ['sonarqube_token', p('sq', 'u_', hex(40))],
  ['buildkite_token', p('bk', 'ua_', hex(40))],
  ['rubygems_key', p('ruby', 'gems_', hex(48))],
  ['flyio_token', p('fo', '1_', alnum(43))],
  ['flyio_token', p('fm', '2_', alnum(120), '==')],
  ['langsmith_key', p('lsv2', '_pt_', hex(32), '_', hex(10))],
  ['langsmith_key', p('lsv2', '_sk_', hex(32), '_', hex(10))],
  ['notion_token', p('ntn', '_', '12345678901', alnum(35))],
  ['grafana_cloud_token', p('glc', '_', alnum(60), '==')],
  ['dynatrace_token', p('dt0c01', '.', upper(24), '.', upper(64))],
  ['readme_key', p('rdme', '_', lower(70))],
  ['prefect_key', p('pnu', '_', alnum(36))],
  ['infracost_key', p('ico', '-', alnum(32))],
  ['scalingo_token', p('tk-us', '-', alnum(48))],
  ['frameio_token', p('fio-u', '-', alnum(64))],
  ['flutterwave_key', p('FLWSECK', '_TEST-', hex(32), '-X')],
  ['cloudflare_origin_ca_key', p('v1.0', '-', hex(24), '-', hex(146))],
  ['twilio_api_key', p('S', 'K', hex(32))],
  ['typeform_token', p('tfp', '_', alnum(44), '_', alnum(14))],
  ['harness_token', p('pat', '.', alnum(22), '.', alnum(24), '.', alnum(20))],
  ['circleci_token', p('CCIPAT', '_', alnum(22), '_', hex(40))],
  ['e2b_api_key', p('e2b', '_', hex(40))],
  ['firecrawl_key', p('fc', '-', hex(32))],
  ['xai_api_key', p('xai', '-', alnum(80))],
  ['mailgun_key', p('key', '-', hex(32))],
];

const { redact } = redactModule;
const reportText = (text) => { const out = redactSecrets(text); return typeof out === 'string' ? out : out.text; };

test('each provider token is masked in the trace with its own type', () => {
  for (const [type, token] of TOKENS) {
    for (const text of [`export TOKEN=${token}`, `{"token":"${token}"}`, `token ${token} ok`]) {
      const out = redact(text).text;
      assert.ok(!out.includes(token), `${type} leaked: ${out}`);
      assert.ok(out.includes('[REDACTED'), `${type} not masked: ${out}`);
    }
    // On its own, the rule that catches it is the provider's.
    assert.equal(redact(`token ${token} ok`).text, `token [REDACTED:${type}] ok`, type);
  }
});

test('a Mailgun key under its env name is still masked', () => {
  const token = p('key', '-', hex(32));
  for (const text of [`MAILGUN_KEY=${token}`, `api: ${token}`]) {
    assert.ok(!redact(text).text.includes(token), text);
    assert.ok(!reportText(text).includes(token), text);
  }
});

test('raytrace report masks every one of them too, from the same list', () => {
  assert.ok(Array.isArray(redactModule.PROVIDER_TOKENS), 'proxy/redact.mjs exports PROVIDER_TOKENS');
  assert.equal(new Set(redactModule.PROVIDER_TOKENS.map(([type]) => type)).size, new Set(TOKENS.map(([type]) => type)).size);
  for (const [type, token] of TOKENS) {
    const out = reportText(`token ${token} ok`);
    assert.equal(out, 'token [REDACTED] ok', `${type}: ${out}`);
  }
});

test('lookalikes that are not tokens stay readable', () => {
  for (const text of [
    'glrt-short', 'the gldt-deploy page', p('sq', 'p_', hex(39)), p('bk', 'ua_', hex(39)), p('fc', '-', 'not-a-key-at-all-here-ok-yes-no!'),
    'key-value store', p('key', '-', hex(31)), 'SKIPPED_TESTS=0', p('S', 'K', hex(31)), 'TASK' + hex(32), 'pat.example.com',
    'e2b_sandbox_id', p('e2b', '_', hex(39)), 'xai-grok', 'ntn_short', 'v1.0-beta', 'phx_router', 'ico-image.png', 'CLOJARS_URL',
    // Hashed cache names from CI logs: the hash after `key-`/`fc-`/`ico-`/`SK` is not a token.
    p('cache-', 'key-', hex(32)), p('node-modules-', 'key-', hex(32)), p('build-', 'fc-', hex(32)), p('app-', 'ico-', alnum(32)),
    p('job-', 'S', 'K', hex(32)), p('v-', 'xai-', alnum(80)),
  ]) {
    assert.equal(redact(text).text, text, text);
    assert.equal(reportText(text), text, text);
  }
});
