import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEgressPolicy, evaluateEgress, evaluateCallEgressViolations } from '../src/egress-policy.mjs';

test('evaluateEgress matches IPv4 literals in rule.domain against IP-only destinations and IPv6-mapped IPv4', () => {
  const denyPolicy = parseEgressPolicy('mode: audit\ndefault: allow\nrules:\n  - action: deny\n    domain: 169.254.169.254\n');
  assert.equal(evaluateEgress(denyPolicy, { ip: '169.254.169.254', port: 80 }).would_block, true);
  assert.equal(evaluateEgress(denyPolicy, { ip: '::ffff:169.254.169.254', port: 80 }).would_block, true);
  assert.equal(evaluateCallEgressViolations({ network: ['169.254.169.254:80'], egressPolicy: denyPolicy }).length, 1);

  const allowPolicy = parseEgressPolicy('mode: audit\ndefault: deny\nrules:\n  - action: allow\n    domain: 10.0.0.1\n');
  assert.equal(evaluateEgress(allowPolicy, { ip: '10.0.0.1', port: 443 }).would_block, false);
  assert.equal(evaluateEgress(allowPolicy, { ip: '10.0.0.2', port: 443 }).would_block, true);
});
