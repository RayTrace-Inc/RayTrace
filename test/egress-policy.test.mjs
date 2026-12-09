import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverEgressPolicyPath, evaluateCallEgressViolations, evaluateEgress, loadEgressPolicy, parseEgressPolicy } from '../src/egress-policy.mjs';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { readTraces } from '../proxy/trace-view.mjs';

test('parseEgressPolicy defaults to audit, warns on enforce, and rejects invalid rules', () => {
  const def = parseEgressPolicy('rules:\n  - action: allow\n    domain: "*.github.com"\n    ports: [80, 443]\n  - action: deny\n    cidr: 169.254.169.254/32\n    reason: block metadata\n');
  assert.equal(def.mode, 'audit');
  assert.deepEqual(def.warnings, []);
  assert.deepEqual(def.rules[0].ports, [80, 443]);
  assert.equal(def.rules[1].reason, 'block metadata');

  const enf = parseEgressPolicy('mode: enforce\ndefault: deny\nrules: []\n');
  assert.equal(enf.warnings.length, 1);
  assert.match(enf.warnings[0], /not active yet/);

  assert.throws(() => parseEgressPolicy('mode: invalid\n'), /mode must be/);
  assert.throws(() => parseEgressPolicy('default: maybe\n'), /default must be/);
  assert.throws(() => parseEgressPolicy('rules:\n  - action: block\n    domain: a.com\n'), /action must be/);
  assert.throws(() => parseEgressPolicy('rules:\n  - action: allow\n'), /must specify "domain" or "cidr"/);
  assert.throws(() => parseEgressPolicy('rules:\n  - action: allow\n    cidr: 999.1.1.1/24\n'), /invalid IPv4\/CIDR/);
  assert.throws(() => parseEgressPolicy('rules:\n  - action: allow\n    domain: "a.*.com"\n'), /wildcard domain/);
});

test('evaluateEgress always sets enforced: false and flags unresolved IPs under domain-allow + default: deny', () => {
  const policy = parseEgressPolicy('mode: enforce\ndefault: deny\nrules:\n  - action: deny\n    cidr: 10.0.0.0/8\n    reason: private network\n  - action: allow\n    domain: "*.github.com"\n    port: 443\n');
  assert.equal(evaluateEgress(policy, { host: 'api.github.com', port: 443 }).action, 'allow');
  assert.equal(evaluateEgress(policy, { host: 'github.com', port: 443 }).action, 'deny');
  assert.equal(evaluateEgress(policy, { host: 'api.github.com', port: 80 }).action, 'deny');

  const priv = evaluateEgress(policy, { ip: '10.42.0.5' });
  assert.equal(priv.action, 'deny');
  assert.equal(priv.would_block, true);
  assert.equal(priv.enforced, false);
  assert.equal(priv.reason, 'private network');

  // Unresolved IP fallback (collector had no DNS host): falls through domain allow-list to default: deny
  const unresolvedIp = evaluateEgress(policy, { ip: '93.184.216.34', port: 443 });
  assert.equal(unresolvedIp.action, 'deny');
  assert.equal(unresolvedIp.source, 'default');
  assert.equal(unresolvedIp.would_block, true);
  assert.equal(unresolvedIp.enforced, false);
});

test('local openEvidenceStore has no network facts (empty violations) while activityFactsForCalls stores audit violations', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-egress-'));
  let store = null;
  t.after(() => { store?.close(); rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(join(dir, '.raytrace'), { recursive: true });
  const yamlPath = join(dir, '.raytrace', 'egress.yaml');
  writeFileSync(yamlPath, 'mode: audit\ndefault: deny\nrules:\n  - action: allow\n    domain: api.anthropic.com\n');

  assert.equal(discoverEgressPolicyPath({ projectRoot: dir, env: {} }), yamlPath);
  const loaded = loadEgressPolicy({ projectRoot: dir, env: {} });
  const direct = evaluateCallEgressViolations({ network: ['api.anthropic.com', 'evil.example:443', '93.184.216.34:443'], egressPolicy: loaded });
  assert.deepEqual(direct.map((v) => v.destination), ['evil.example:443', '93.184.216.34:443']);
  assert.equal(direct.every((v) => v.action === 'audit' && v.would_block && !v.enforced), true);

  // Real local SQLite store (no wrapper/stub): openEvidenceStore does not record network facts yet -> egress_violations stays []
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
  const [localTrace] = await readTraces(store, { projectRoot: dir, includeHistory: true, includeActivity: true });
  assert.deepEqual(localTrace.callVerifications[0].egress_violations, []);

  // Store implementing activityFactsForCalls (hosted Postgres contract) audits violations honestly
  const hostedStore = {
    exchangeRows: () => store.exchangeRows({ history: true }),
    divergence: (ids) => store.divergence(ids),
    descendants: (ids) => store.descendants(ids),
    snapshotsForCalls: (ids, opts) => store.snapshotsForCalls(ids, opts),
    activityFactsForCalls: async () => new Map([['c_net', [{ kind: 'dns', subject: 'blocked.invalid' }, { kind: 'network', subject: '93.184.216.34:443' }]]]),
  };
  const [hostedTrace] = await readTraces(hostedStore, { projectRoot: dir, includeHistory: true, includeActivity: true });
  assert.deepEqual(hostedTrace.callVerifications[0].egress_violations.map((v) => v.destination), ['blocked.invalid', '93.184.216.34:443']);
  assert.equal(hostedTrace.callVerifications[0].egress_violations.every((v) => v.enforced === false && v.action === 'audit'), true);
});
