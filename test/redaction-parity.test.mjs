import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

// Parity guard: provider tokens must be masked both in stored traces
// (canonical redactor) and in report text posted to PR comments.
// Dummy values are built from parts so this file holds nothing a scanner flags.
const TOKENS = [
  ['openrouter', 'sk-' + 'or-' + 'aBcDeFgHiJkLmNoP'],
  ['google', 'AIza' + 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q'],
  ['gitlab', 'glpat-' + 'Ab12Cd34Ef56Gh78Ij90'],
  ['npm', 'npm_' + 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789'],
  ['huggingface', 'hf_' + 'aBcDeFgHiJkLmNoPqRsTuVwXyZ012345'],
  ['stripe webhook', 'whsec_' + 'aBcDeFgHiJkLmNoPqRsT'],
  ['sendgrid', 'S' + 'G.' + 'aBcDeFgHiJkLmNoPqRsT12' + '.' + 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789aBcDeFg'],
  ['digitalocean', 'do' + 'p_v1_' + '0123456789abcdef'.repeat(4)],
  ['shopify', 'shp' + 'at_' + '0123456789abcdef'.repeat(2)],
  ['pypi', 'py' + 'pi-' + 'AgEIcHlwaS5vcmc' + 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789aBcDeFgHiJkLmNoPq'],
  ['vault', 'hv' + 's.' + 'CAESIaBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789'],
  ['telegram', '7123456789' + ':A' + 'aBcDeFgHiJkLmNoPqRsTuVwXyZ01234567'],
  ['discord webhook', 'https://discord.com/api/' + 'webhooks/123456789012345678/' + 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789aBcDeFgHiJkLmNoPqRsTuVwXyZ'],
  ['google oauth', 'ya' + '29.' + 'a0AfB_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789'],
];

// Secrets the report already hid but stored traces kept as typed. The value
// alone must be gone from both.
const SECRET = 'aB3dE5fG7hJ9kLmN2pQ4rS6tU8vWxYz';
const IN_CONTEXT = [
  ['--token with a space', 'vault login --token ' + SECRET],
  ['--api-key with a space', 'cli --api-key ' + SECRET],
  ['--password with a space', 'tool --password ' + SECRET],
  ['a bearer token outside a header', 'TOKEN="Bearer ' + SECRET + '"'],
  ['an Azure account key', 'DefaultEndpointsProtocol=https;AccountKey=' + SECRET.repeat(3).slice(0, 86) + '==;EndpointSuffix=core.windows.net'],
  ['a pre-signed URL signature', 'https://demo.blob.core.windows.net/c/f?sv=2022-11-02&sig=' + SECRET + '%3D'],
];

for (const [name, text] of IN_CONTEXT) {
  test('canonical and report both mask ' + name, () => {
    const canonical = redact(text);
    assert.ok(!canonical.text.includes(SECRET.slice(0, 20)), 'canonical leaked: ' + canonical.text);
    const report = redactSecrets(text);
    assert.ok(!report.text.includes(SECRET.slice(0, 20)), 'report leaked: ' + report.text);
  });
}

for (const [name, token] of TOKENS) {
  test('canonical and report both mask bare ' + name, () => {
    const canonical = redact('out ' + token);
    assert.ok(!canonical.text.includes(token), 'canonical leaked: ' + canonical.text);
    assert.ok(canonical.count >= 1, 'canonical counted nothing');
    const report = redactSecrets('out ' + token);
    assert.ok(!report.text.includes(token), 'report leaked: ' + report.text);
    assert.ok(report.count >= 1, 'report counted nothing');
  });
}
