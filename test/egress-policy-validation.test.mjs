import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEgressPolicy } from '../src/egress-policy.mjs';

test('parseEgressPolicy rejects unsupported versions and unterminated or trailing-text quotes', () => {
  assert.throws(
    () => parseEgressPolicy('version: 2\nmode: enforce\ndefault: deny\nrules: []\n'),
    /unsupported version/i,
  );
  assert.throws(
    () => parseEgressPolicy('version: "abc"\nmode: enforce\ndefault: deny\nrules: []\n'),
    /unsupported version/i,
  );
  assert.throws(
    () => parseEgressPolicy('version: 1\nmode: audit\ndefault: allow\nrules:\n  - domain: evil.test\n    action: deny\n    reason: "block\n'),
    /unterminated quoted value/i,
  );
  assert.throws(
    () => parseEgressPolicy('version: 1\nmode: audit\ndefault: allow\nrules:\n  - domain: "evil.test" extra\n    action: deny\n'),
    /unexpected text after quoted value/i,
  );

  const valid = parseEgressPolicy("version: 1\nmode: audit\ndefault: allow\nrules:\n  - domain: \"evil.test\"\n    action: deny\n    reason: 'agent''s telemetry'\n");
  assert.equal(valid.version, 1);
  assert.equal(valid.rules[0].domain, 'evil.test');
  assert.equal(valid.rules[0].reason, "agent's telemetry");
});
