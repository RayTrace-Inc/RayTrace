// `stripComment` in src/egress-policy.mjs must follow YAML quote/escape rules
// (matching `parseScalar`) so trailing backslashes in single- or double-quoted
// scalars do not swallow inline `# comments`.

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseEgressPolicy } from '../src/egress-policy.mjs';

test('parses inline comments after backslash-terminated single and double quoted scalars', () => {
  const singleYaml = [
    'version: 1',
    'mode: audit',
    'default: allow',
    'rules:',
    '  - action: deny',
    '    domain: evil.com',
    "    reason: 'C:\\temp\\' # windows path",
  ].join('\n');
  const single = parseEgressPolicy(singleYaml);
  assert.equal(single.rules[0].reason, 'C:\\temp\\');

  const doubleYaml = [
    'version: 1',
    'mode: audit',
    'default: allow',
    'rules:',
    '  - action: deny',
    '    domain: evil.com',
    '    reason: "C:\\\\temp\\\\" # windows path',
  ].join('\n');
  const dbl = parseEgressPolicy(doubleYaml);
  assert.equal(dbl.rules[0].reason, 'C:\\\\temp\\\\');
});

test('preserves hash inside quotes and escaped single quotes before comments', () => {
  const yaml = [
    'version: 1',
    'mode: audit',
    'default: allow',
    'rules:',
    '  - action: deny',
    '    domain: evil.com',
    "    reason: 'it''s # not a comment' # real comment",
  ].join('\n');
  const parsed = parseEgressPolicy(yaml);
  assert.equal(parsed.rules[0].reason, "it's # not a comment");
});
