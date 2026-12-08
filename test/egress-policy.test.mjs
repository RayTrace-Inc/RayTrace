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
} from '../src/egress-policy.mjs';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { readTraces } from '../proxy/trace-view.mjs';

test('parseEgressPolicy parses rules, wildcards, CIDRs, ports, and comments', () => {
  const policy = parseEgressPolicy('version: 1\nmode: audit\ndefault: deny\nrules:\n  - action: allow\n    domain: "*.github.com"\n    ports: [80, 443]\n  - action: deny\n    cidr: 169.254.169.254/32\n    reason: block metadata\n  - action: allow\n    ip: 10.20.30.40\n    port: 8443\n');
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
  const policy = parseEgressPolicy('mode: enforce\ndefault: deny\nrules:\n  - action: deny\n    cidr: 10.0.0.0/8\n    reason: private network\n  - action: allow\n    domain: "*.github.com"\n    port: 443\n  - action: allow\n    domain: registry.npmjs.org\n');
  assert.equal(evaluateEgress(policy, { host: 'api.github.com', port: 443 }).action, 'allow');
  assert.equal(evaluateEgress(policy, { host: 'github.com', port: 443 }).action, 'deny');
  assert.equal(evaluateEgress(policy, { host: 'api.github.com', port: 80 }).action, 'deny');
  assert.equal(evaluateEgress(policy, { host: 'registry.npmjs.org' }).action, 'allow');

  const priv = evaluateEgress(policy, { ip: '10.42.0.5' });
  assert.equal(priv.action, 'deny');
  assert.equal(priv.enforced, true);
  assert.equal(priv.would_block, true);
  assert.equal(priv.reason, 'private network');

  const audited = evaluateEgress(parseEgressPolicy('mode: audit\ndefault: deny\nrules: []\n'), { host: 'evil.example' });
  assert.equal(audited.would_block, true);
  assert.equal(audited.enforced, false);
});

test('real SQLite evidence store + .raytrace/egress.yaml -> readTraces flags egress_violations', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-egress-'));
  let store = null;
  t.after(() => { store?.close(); rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(join(dir, '.raytrace'), { recursive: true });
  const yamlPath = join(dir, '.raytrace', 'egress.yaml');
  writeFileSync(yamlPath, 'mode: audit\ndefault: deny\nrules:\n  - action: allow\n    domain: api.anthropic.com\n');

  assert.equal(discoverEgressPolicyPath({ projectRoot: dir, env: {} }), yamlPath);
  const loaded = loadEgressPolicy({ projectRoot: dir, env: {} });
  assert.equal(loaded.mode, 'audit');

  const direct = evaluateCallEgressViolations({
    network: ['api.anthropic.com', 'evil.example:443'],
    activityFacts: [{ kind: 'dns', subject: '10.0.0.5' }],
    egressPolicy: loaded,
  });
  assert.deepEqual(direct.map((v) => v.destination), ['evil.example:443', '10.0.0.5']);
  assert.equal(direct[0].action, 'audit');

  store = openEvidenceStore(join(dir, 'evidence.db'));
  const ts = Date.now();
  store.recordExchange({
    event_type: 'model.exchange', span_id: 'ex_egress_1', trace_id: 'turn_egress_1', session_id: 'sess_egress',
    session_started_at: new Date(ts - 1000).toISOString(), provider: 'anthropic', route: '/v1/messages', method: 'POST',
    timestamp: new Date(ts).toISOString(), completed_at: new Date(ts + 500).toISOString(),
    metrics: { cost: null, input_tokens: 10, output_tokens: 20 },
    request: { headers: {}, bytes: 50, sha256: 'r1', payload: { model: 'claude-sonnet-4', input: [{ role: 'user', type: 'message', content: 'fetch' }] } },
    response: { status: 200, headers: {}, bytes: 100, sha256: 's1', payload: { output: [{ type: 'function_call', call_id: 'c_net', name: 'Bash', arguments: '{"command":"curl https://blocked.invalid"}' }] } },
  });
  const dbWithNet = Object.assign(Object.create(store), {
    activityFactsForCalls: async () => new Map([['c_net', [{ kind: 'dns', subject: 'blocked.invalid' }]]]),
  });
  const [trace] = await readTraces(dbWithNet, { projectRoot: dir, includeHistory: true, includeActivity: true });
  assert.equal(trace.callVerifications[0].egress_violations.length, 1);
  assert.equal(trace.callVerifications[0].egress_violations[0].destination, 'blocked.invalid');
  assert.equal(trace.callVerifications[0].egress_violations[0].action, 'audit');
});
