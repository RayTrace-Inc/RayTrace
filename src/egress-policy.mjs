// Egress firewall policy (.raytrace/egress.yaml): parser, validator, and
// audit/enforce evaluator for outbound domains, IPv4/CIDRs, and ports (#172).
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const TOP_KEYS = new Set(['version', 'mode', 'default', 'rules']);
const RULE_KEYS = new Set(['action', 'domain', 'cidr', 'ip', 'port', 'ports', 'reason']);
const MODES = new Set(['enforce', 'audit']);
const ACTIONS = new Set(['allow', 'deny']);

function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === quote && line[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function parseScalar(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
  if (/^\d+$/.test(s)) return Number(s);
  if (s === 'true') return true;
  if (s === 'false') return false;
  return s;
}

function parseValue(raw) {
  const s = String(raw ?? '').trim();
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    return inner ? inner.split(',').map((item) => parseScalar(item)) : [];
  }
  return parseScalar(s);
}

function parseIpv4(ip) {
  const parts = String(ip ?? '').trim().split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    num = ((num << 8) | n) >>> 0;
  }
  return num;
}

function parseCidr(raw) {
  const text = String(raw ?? '').trim();
  const slash = text.indexOf('/');
  const ipStr = slash === -1 ? text : text.slice(0, slash);
  const ip = parseIpv4(ipStr);
  if (ip === null) return null;
  const prefix = slash === -1 ? 32 : Number(text.slice(slash + 1));
  if (slash !== -1 && (!/^\d{1,2}$/.test(text.slice(slash + 1)) || prefix < 0 || prefix > 32)) return null;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return { raw: slash === -1 ? `${ipStr}/32` : text, network: (ip & mask) >>> 0, mask };
}

function normalizePorts(rawPort, rawPorts, lineNo) {
  const raw = rawPorts !== undefined ? rawPorts : rawPort;
  if (raw === undefined) return null;
  const list = Array.isArray(raw) ? raw : [raw];
  if (!list.length) throw new Error(`egress policy line ${lineNo}: port list cannot be empty`);
  return list.map((item) => {
    const n = typeof item === 'number' ? item : Number(String(item).trim());
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`egress policy line ${lineNo}: invalid port "${item}"`);
    return n;
  });
}

function normalizeDomain(raw, lineNo) {
  const d = String(raw ?? '').trim().toLowerCase().replace(/\.+$/, '');
  if (!d || /\s/.test(d) || d.includes('://') || d.includes('/')) throw new Error(`egress policy line ${lineNo}: invalid domain "${raw}"`);
  if (d.includes('*') && (!d.startsWith('*.') || d.slice(2).includes('*'))) {
    throw new Error(`egress policy line ${lineNo}: wildcard domain must be "*.example.com", got "${raw}"`);
  }
  return d;
}

function validateRule(rule, lineNo) {
  for (const key of Object.keys(rule)) {
    if (!RULE_KEYS.has(key)) throw new Error(`egress policy line ${lineNo}: unknown rule key "${key}"`);
  }
  const action = String(rule.action ?? '').trim().toLowerCase();
  if (!ACTIONS.has(action)) throw new Error(`egress policy line ${lineNo}: rule action must be "allow" or "deny"`);
  const hasDomain = rule.domain !== undefined && String(rule.domain).trim() !== '';
  const rawCidr = rule.cidr ?? rule.ip;
  const hasCidr = rawCidr !== undefined && String(rawCidr).trim() !== '';
  if (!hasDomain && !hasCidr) throw new Error(`egress policy line ${lineNo}: rule must specify "domain" or "cidr"/"ip"`);
  const domain = hasDomain ? normalizeDomain(rule.domain, lineNo) : null;
  const cidr = hasCidr ? parseCidr(rawCidr) : null;
  if (hasCidr && !cidr) throw new Error(`egress policy line ${lineNo}: invalid IPv4/CIDR "${rawCidr}"`);
  const ports = normalizePorts(rule.port, rule.ports, lineNo);
  const label = [domain, cidr?.raw, ports ? `:${ports.join(',')}` : null].filter(Boolean).join(' ');
  return { action, domain, cidr, ports, reason: rule.reason ? String(rule.reason) : null, label };
}

/** Parses and validates `.raytrace/egress.yaml`. */
export function parseEgressPolicy(text, { sourcePath = null } = {}) {
  const doc = { version: 1, mode: 'audit', default: 'allow', rules: [] };
  let inRules = false;
  let current = null;
  let currentLine = 0;
  const flush = () => { if (current) { doc.rules.push(validateRule(current, currentLine)); current = null; } };

  for (const [idx, rawLine] of String(text ?? '').split(/\r?\n/).entries()) {
    const lineNo = idx + 1;
    const cleaned = stripComment(rawLine).replace(/\t/g, '  ');
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    const trimmed = cleaned.trim();
    const parseKv = (str) => {
      const colon = str.indexOf(':');
      if (colon <= 0) throw new Error(`egress policy line ${lineNo}: expected "key: value"`);
      return [str.slice(0, colon).trim(), str.slice(colon + 1).trim()];
    };

    if (indent === 0 && !trimmed.startsWith('-')) {
      flush();
      inRules = false;
      const [key, val] = parseKv(trimmed);
      if (!TOP_KEYS.has(key)) throw new Error(`egress policy line ${lineNo}: unknown key "${key}"`);
      if (key === 'rules') {
        if (val && val !== '[]') throw new Error(`egress policy line ${lineNo}: "rules" must be a list`);
        inRules = true;
      } else doc[key] = parseScalar(val);
    } else if (!inRules) {
      throw new Error(`egress policy line ${lineNo}: unexpected indentation outside "rules"`);
    } else if (trimmed.startsWith('-')) {
      flush();
      current = {};
      currentLine = lineNo;
      const afterDash = trimmed.slice(1).trim();
      if (afterDash) {
        const [k, v] = parseKv(afterDash);
        current[k] = parseValue(v);
      }
    } else {
      if (!current) throw new Error(`egress policy line ${lineNo}: expected "-" for rule item`);
      const [k, v] = parseKv(trimmed);
      current[k] = parseValue(v);
    }
  }
  flush();

  const mode = String(doc.mode).toLowerCase();
  if (!MODES.has(mode)) throw new Error(`egress policy: mode must be "enforce" or "audit" (got "${doc.mode}")`);
  const fallback = String(doc.default).toLowerCase();
  if (!ACTIONS.has(fallback)) throw new Error(`egress policy: default must be "allow" or "deny" (got "${doc.default}")`);
  // Only a local sandbox has the firewall (worker/sandbox/network.py) that can
  // enforce this: elsewhere the mode is a wish, and says so.
  const warnings = mode === 'enforce' ? ['mode "enforce" is only enforced inside a local sandbox: this policy is audited, not blocked, and reports enforced: false.'] : [];
  return { version: Number(doc.version) || 1, mode, default: fallback, rules: doc.rules, warnings, sourcePath };
}

/** Finds `.raytrace/egress.yaml` (or `RAYTRACE_EGRESS_POLICY`). */
export function discoverEgressPolicyPath({ projectRoot = process.cwd(), explicitPath = null, env = process.env } = {}) {
  if (explicitPath) return resolve(projectRoot, explicitPath);
  if (env.RAYTRACE_EGRESS_POLICY) return resolve(projectRoot, env.RAYTRACE_EGRESS_POLICY);
  for (const name of ['egress.yaml', 'egress.yml']) {
    const candidate = join(projectRoot, '.raytrace', name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function loadEgressPolicy(options = {}) {
  const policyPath = discoverEgressPolicyPath(options);
  if (!policyPath) return null;
  if (!existsSync(policyPath)) throw new Error(`Egress policy file not found: ${policyPath}`);
  return parseEgressPolicy(readFileSync(policyPath, 'utf8'), { sourcePath: policyPath });
}

export function matchDomain(pattern, host) {
  const clean = String(host ?? '').trim().toLowerCase().replace(/\.+$/, '');
  if (!pattern || !clean) return false;
  if (!pattern.startsWith('*.')) return clean === pattern;
  const suffix = pattern.slice(2);
  return clean.endsWith(`.${suffix}`) && clean.length > suffix.length + 1;
}

export function matchCidr(cidr, ip) {
  const parsed = parseIpv4(ip);
  return parsed !== null && Boolean(cidr) && ((parsed & cidr.mask) >>> 0) === cidr.network;
}

function splitDestination(dest) {
  const raw = String(dest ?? '').trim();
  const hostPort = /^([^:\s]+):(\d{1,5})$/.exec(raw);
  const target = hostPort ? hostPort[1] : raw;
  const port = hostPort ? Number(hostPort[2]) : null;
  return parseIpv4(target) !== null ? { host: null, ip: target, port } : { host: target, ip: null, port };
}

/** Evaluates `{ host, ip, port }` against `policy` (first match wins). */
export function evaluateEgress(policy, { host = null, ip = null, port = null } = {}) {
  const mode = policy?.mode ?? 'audit';
  const fallback = policy?.default ?? 'allow';
  for (const rule of policy?.rules ?? []) {
    if (rule.domain && !matchDomain(rule.domain, host)) continue;
    if (rule.cidr && !matchCidr(rule.cidr, ip)) continue;
    if (rule.ports && (port == null || !rule.ports.includes(Number(port)))) continue;
    const deny = rule.action === 'deny';
    return { destination: host || ip || '', host, ip, port, action: rule.action, mode, would_block: deny, enforced: false, rule: rule.label, source: 'policy', reason: rule.reason };
  }
  const deny = fallback === 'deny';
  return { destination: host || ip || '', host, ip, port, action: fallback, mode, would_block: deny, enforced: false, rule: 'default', source: 'default', reason: null };
}

/** The rules the sandbox firewall is given for this policy (worker/sandbox/network.py). */
export function sandboxEgressRules(policy) {
  if (!policy) return null;
  return {
    version: policy.version ?? 1,
    mode: policy.mode,
    default: policy.default,
    rules: (policy.rules ?? []).map(({ action, domain, cidr, ip, ports, port, label }) =>
      ({ action, ...(domain ? { domain } : {}), ...(cidr?.raw ? { cidr: cidr.raw } : {}), ...(ip ? { ip } : {}),
        ...(ports ? { ports } : {}), ...(!ports && port ? { port } : {}), label })),
  };
}

/** Destinations the sandbox's firewall refused: engine.py marks such a
 * connection `refused_by_policy` on the fact, the one witness a rule acted. */
export function refusedByPolicy(activityFacts = []) {
  return (activityFacts ?? []).filter((fact) => fact?.kind === 'network'
    && fact?.outcomes && Number(fact.outcomes.refused_by_policy) > 0)
    .map((fact) => String(fact.subject));
}

/** Evaluates the destinations a call connected to against `egressPolicy`.
 *
 * Only connections: a lookup is how one gets its host, carries no port, and
 * `default: deny` would flag it just because a port-scoped allow cannot match.
 * A connection no lookup named is judged by its address, falling to `default`. */
export function evaluateCallEgressViolations({ network = [], activityFacts = [], egressPolicy, policyActive = false } = {}) {
  if (!egressPolicy) return [];
  // `policyActive`: the sandbox's firewall was given these rules and took them.
  const enforced = policyActive && egressPolicy.mode === 'enforce';
  const subjects = new Set();
  for (const dest of network ?? []) if (dest) subjects.add(String(dest));
  for (const fact of activityFacts ?? []) {
    if (fact?.kind === 'network' && fact?.subject) subjects.add(String(fact.subject));
  }
  const violations = [];
  for (const subject of subjects) {
    const decision = evaluateEgress(egressPolicy, splitDestination(subject));
    if (!decision.would_block) continue;
    violations.push({
      destination: subject,
      action: egressPolicy.mode === 'audit' ? 'audit' : 'deny',
      would_block: true,
      enforced,
      rule: decision.rule,
      reason: decision.reason,
    });
  }
  return violations;
}
