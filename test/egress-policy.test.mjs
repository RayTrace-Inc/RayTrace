import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  discoverEgressPolicyPath,
  evaluateCallEgressViolations,
  evaluateEgress,
  loadEgressPolicy,
  parseEgressPolicy,
  serializeEgressPolicyForVm,
} from '../src/egress-policy.mjs';
import { readTraces } from '../proxy/trace-view.mjs';

test('parseEgressPolicy parses rules, wildcards, CIDRs, ports, and comments', () => {
  const policy = parseEgressPolicy(`
version: 1
mode: audit
default: deny
rules:
  - action: allow
    domain: "*.github.com"
    ports: [80, 443]
  - action: deny
    cidr: 169.254.169.254/32
    reason: block metadata
  - action: allow
    ip: 10.20.30.40
    port: 8443
`);
  assert.equal(policy.mode, 'audit');
  assert.equal(policy.default, 'deny');
  assert.equal(policy.rules.length, 3);
  assert.deepEqual(policy.rules[0].ports, [80, 443]);
  assert.equal(policy.rules[1].reason, 'block metadata');
  assert.equal(policy.rules[2].cidr.raw, '10.20.30.40/32');
});

test('parseEgressPolicy rejects invalid mode, action, CIDR, port, and missing target', () => {
  assert.throws(() => parseEgressPolicy('mode: invalid\n'), /mode must be/);
  assert.throws(() => parseEgressPolicy('default: maybe\n'), /default must be/);
  assert.throws(() => parseEgressPolicy('rules:\n  - action: block\n    domain: a.com\n'), /action must be/);
  assert.throws(() => parseEgressPolicy('rules:\n  - action: allow\n'), /must specify "domain" or "cidr"/);
  assert.throws(() => parseEgressPolicy('rules:\n  - action: allow\n    cidr: 999.1.1.1/24\n'), /invalid IPv4\/CIDR/);
  assert.throws(() => parseEgressPolicy('rules:\n  - action: allow\n    domain: a.com\n    port: 70000\n'), /invalid port/);
  assert.throws(() => parseEgressPolicy('rules:\n  - action: allow\n    domain: "a.*.com"\n'), /wildcard domain/);
});

test('evaluateEgress evaluates domains, wildcards, CIDRs, ports, and enforce vs audit modes', () => {
  const policy = parseEgressPolicy(`
mode: enforce
default: deny
rules:
  - action: deny
    cidr: 10.0.0.0/8
    reason: private network
  - action: allow
    domain: "*.github.com"
    port: 443
  - action: allow
    domain: registry.npmjs.org
`);
  assert.equal(evaluateEgress(policy, { host: 'api.github.com', port: 443 }).action, 'allow');
  assert.equal(evaluateEgress(policy, { host: 'github.com', port: 443 }).action, 'deny');
  assert.equal(evaluateEgress(policy, { host: 'api.github.com', port: 80 }).action, 'deny');
  assert.equal(evaluateEgress(policy, { host: 'registry.npmjs.org' }).action, 'allow');

  const priv = evaluateEgress(policy, { ip: '10.42.0.5' });
  assert.equal(priv.action, 'deny');
  assert.equal(priv.enforced, true);
  assert.equal(priv.would_block, true);
  assert.equal(priv.reason, 'private network');

  const audit = parseEgressPolicy('mode: audit\ndefault: deny\nrules: []\n');
  const audited = evaluateEgress(audit, { host: 'evil.example' });
  assert.equal(audited.would_block, true);
  assert.equal(audited.enforced, false);
});

test('discoverEgressPolicyPath and loadEgressPolicy respect precedence and serialize for VM', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-egress-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.raytrace'), { recursive: true });
  const yamlPath = join(dir, '.raytrace', 'egress.yaml');
  writeFileSync(yamlPath, 'mode: audit\ndefault: deny\nrules:\n  - action: allow\n    domain: pypi.org\n');

  assert.equal(discoverEgressPolicyPath({ projectRoot: dir, env: {} }), yamlPath);
  const loaded = loadEgressPolicy({ projectRoot: dir, env: {} });
  assert.equal(loaded.mode, 'audit');
  const vmJson = serializeEgressPolicyForVm(loaded);
  assert.deepEqual(vmJson, {
    version: 1,
    mode: 'audit',
    default: 'deny',
    rules: [{ action: 'allow', domain: 'pypi.org' }],
  });
});

test('evaluateCallEgressViolations and readTraces attach egress_violations per call', async () => {
  const egressPolicy = parseEgressPolicy(`
mode: audit
default: deny
rules:
  - action: allow
    domain: api.anthropic.com
`);
  const direct = evaluateCallEgressViolations({
    network: ['api.anthropic.com', 'evil.example:443'],
    activityFacts: [{ kind: 'dns', subject: '10.0.0.5' }],
    egressPolicy,
  });
  assert.equal(direct.length, 2);
  assert.deepEqual(direct.map((v) => v.destination), ['evil.example:443', '10.0.0.5']);
  assert.equal(direct[0].action, 'audit');
  assert.equal(direct[0].enforced, false);

  const db = {
    exchangeRows: async () => [{
      span_id: 'ex_1',
      trace_id: 'turn_1',
      session_id: 'host',
      provider: 'test',
      timestamp: '2026-12-08T00:00:00.000Z',
      request: { payload: { input: [] } },
      response: { payload: { output: [{ type: 'function_call', call_id: 'c1', name: 'Bash', arguments: '{}' }] } },
    }],
    divergence: async () => [{ span_id: 'ex_1', output_index: 0, call_id: 'c1', outcome: 'executed', pid: 1, kernel_confirmed: 1, status: 'completed' }],
    descendants: async () => [],
    snapshotsForCalls: async () => new Map(),
    activityFactsForCalls: async () => new Map([['c1', [{ kind: 'dns', subject: 'blocked.invalid' }]]]),
  };
  const [trace] = await readTraces(db, { includeHistory: true, includeActivity: true, egressPolicy });
  assert.equal(trace.callVerifications[0].egress_violations.length, 1);
  assert.equal(trace.callVerifications[0].egress_violations[0].destination, 'blocked.invalid');
});
