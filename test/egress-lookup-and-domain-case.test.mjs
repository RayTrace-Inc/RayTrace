import test from 'node:test';
import assert from 'node:assert/strict';

import { evaluateCallEgressViolations, matchDomain, parseEgressPolicy } from '../src/egress-policy.mjs';

test('matchDomain normalizes pattern case and trailing dots', () => {
  assert.equal(matchDomain('API.GitHub.COM', 'api.github.com'), true);
  assert.equal(matchDomain('*.GitHub.COM.', 'api.github.com'), true);
  assert.equal(matchDomain('*.GitHub.COM', 'github.com'), false);
});

test('evaluateCallEgressViolations skips lookup facts under port-scoped default-deny policies', () => {
  const policy = parseEgressPolicy(`
version: 1
mode: enforce
default: deny
rules:
  - action: allow
    domain: api.github.com
    port: 443
`);

  const violations = evaluateCallEgressViolations({
    network: ['api.github.com', 'api.github.com:443'],
    activityFacts: [
      { kind: 'network', effect: 'lookup', subject: 'api.github.com', host: 'api.github.com', port: null },
      { kind: 'network', effect: 'connect', subject: 'api.github.com:443', host: 'api.github.com', ip: '140.82.116.6', port: 443 },
    ],
    egressPolicy: policy,
  });

  assert.deepEqual(violations, []);
});

test('evaluateCallEgressViolations still flags disallowed connect facts alongside lookups', () => {
  const policy = parseEgressPolicy(`
version: 1
mode: enforce
default: deny
rules:
  - action: allow
    domain: api.github.com
    port: 443
`);

  const violations = evaluateCallEgressViolations({
    network: ['api.github.com', 'evil.example:8443'],
    activityFacts: [
      { kind: 'network', effect: 'lookup', subject: 'api.github.com', host: 'api.github.com', port: null },
      { kind: 'network', effect: 'connect', subject: 'evil.example:8443', host: 'evil.example', ip: '93.184.216.34', port: 8443 },
    ],
    egressPolicy: policy,
  });

  assert.equal(violations.length, 1);
  assert.equal(violations[0].destination, 'evil.example:8443');
  assert.equal(violations[0].rule, 'default');
});
