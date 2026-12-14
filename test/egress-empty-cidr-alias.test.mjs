import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEgressPolicy } from '../src/egress-policy.mjs';

test('an empty CIDR alias cannot silently discard an IP constraint', () => {
  for (const fields of ['cidr: ""\n    ip: 10.0.0.0/8', 'cidr: 10.0.0.0/8\n    ip: ""', 'cidr: ""']) {
    assert.throws(() => parseEgressPolicy(`default: deny\nrules:\n  - domain: example.com\n    action: allow\n    ${fields}\n`), /invalid|different/i);
  }
});
