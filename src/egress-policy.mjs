// Egress firewall policy (.raytrace/egress.yaml): parser, validator, and
// audit/enforce evaluator for outbound domains, IPv4/CIDRs, and ports (#172).
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadFilePolicy } from './file-policy.mjs';

const TOP_KEYS = new Set(['version', 'mode', 'default', 'rules']);
const RULE_KEYS = new Set(['action', 'domain', 'cidr', 'ip', 'port', 'ports', 'reason']);
const MODES = new Set(['enforce', 'audit']);
const ACTIONS = new Set(['allow', 'deny']);

function stripInlineComment(line) {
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
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  if (/^\d+$/.test(s)) return Number(s);
  if (s === 'true') return true;
  if (s === 'false') return false;
  return s;
}

function parseInlineArray(raw) {
  const s = String(raw ?? '').trim();
  if (!s.startsWith('[') || !s.endsWith(']')) return null;
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];
  return inner.split(',').map((item) => parseScalar(item));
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
  if (slash !== -1 && (!/^\d{1,2}$/.test(text.slice(slash + 1)) || prefix < 0 || prefix > 32)) {
    return null;
  }
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return { raw: slash === -1 ? `${ipStr}/32` : text, network: (ip & mask) >>> 0, mask };
}

function normalizePorts(rawPort, rawPorts, lineNo) {
  const raw = rawPorts !== undefined ? rawPorts : rawPort;
  if (raw === undefined) return null;
  const list = Array.isArray(raw) ? raw : [raw];
  if (!list.length) throw new Error(`egress policy line ${lineNo}: port list cannot be empty`);
  const parsed = list.map((item) => {
    const n = typeof item === 'number' ? item : Number(String(item).trim());
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      throw new Error(`egress policy line ${lineNo}: invalid port "${item}" (expected 1-65535)`);
    }
    return n;
  });
  return parsed;
}

function normalizeDomain(raw, lineNo) {
  const d = String(raw ?? '').trim().toLowerCase().replace(/\.+$/, '');
  if (!d || /\s/.test(d) || d.includes('://') || d.includes('/')) {
    throw new Error(`egress policy line ${lineNo}: invalid domain "${raw}"`);
  }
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
  if (!ACTIONS.has(action)) {
    throw new Error(`egress policy line ${lineNo}: rule action must be "allow" or "deny"`);
  }
  const hasDomain = rule.domain !== undefined && String(rule.domain).trim() !== '';
  const rawCidr = rule.cidr ?? rule.ip;
  const hasCidr = rawCidr !== undefined && String(rawCidr).trim() !== '';
  if (!hasDomain && !hasCidr) {
    throw new Error(`egress policy line ${lineNo}: rule must specify "domain" or "cidr"/"ip"`);
  }
  const domain = hasDomain ? normalizeDomain(rule.domain, lineNo) : null;
  const cidr = hasCidr ? parseCidr(rawCidr) : null;
  if (hasCidr && !cidr) {
    throw new Error(`egress policy line ${lineNo}: invalid IPv4/CIDR "${rawCidr}"`);
  }
  const ports = normalizePorts(rule.port, rule.ports, lineNo);
  const label = [domain, cidr?.raw, ports ? `:${ports.join(',')}` : null].filter(Boolean).join(' ');
  return {
    action,
    domain,
    cidr,
    ports,
    reason: rule.reason ? String(rule.reason) : null,
    label,
  };
}

/** Parses and validates `.raytrace/egress.yaml`. */
export function parseEgressPolicy(text, { sourcePath = null } = {}) {
  const doc = { version: 1, mode: 'enforce', default: 'allow', rules: [] };
  const lines = String(text ?? '').split(/\r?\n/);
  let inRules = false;
  let currentRule = null;
  let currentRuleLine = 0;

  const flushRule = () => {
    if (!currentRule) return;
    doc.rules.push(validateRule(currentRule, currentRuleLine));
    currentRule = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const cleaned = stripInlineComment(lines[i]).replace(/\t/g, '  ');
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    const trimmed = cleaned.trim();

    if (indent === 0 && !trimmed.startsWith('-')) {
      flushRule();
      inRules = false;
      const colon = trimmed.indexOf(':');
      if (colon <= 0) throw new Error(`egress policy line ${lineNo}: expected "key: value"`);
      const key = trimmed.slice(0, colon).trim();
      const val = trimmed.slice(colon + 1).trim();
      if (!TOP_KEYS.has(key)) throw new Error(`egress policy line ${lineNo}: unknown key "${key}"`);
      if (key === 'rules') {
        if (val && val !== '[]') throw new Error(`egress policy line ${lineNo}: "rules" must be a list`);
        inRules = true;
      } else {
        doc[key] = parseScalar(val);
      }
      continue;
    }

    if (!inRules) throw new Error(`egress policy line ${lineNo}: unexpected indentation outside "rules"`);

    if (trimmed.startsWith('-')) {
      flushRule();
      currentRule = {};
      currentRuleLine = lineNo;
      const afterDash = trimmed.slice(1).trim();
      if (afterDash) {
        const colon = afterDash.indexOf(':');
        if (colon <= 0) throw new Error(`egress policy line ${lineNo}: expected "key: value" after "-"`);
        const k = afterDash.slice(0, colon).trim();
        const v = afterDash.slice(colon + 1).trim();
        currentRule[k] = parseInlineArray(v) ?? parseScalar(v);
      }
      continue;
    }

    if (!currentRule) throw new Error(`egress policy line ${lineNo}: expected "-" for rule item`);
    const colon = trimmed.indexOf(':');
    if (colon <= 0) throw new Error(`egress policy line ${lineNo}: expected "key: value"`);
    const k = trimmed.slice(0, colon).trim();
    const v = trimmed.slice(colon + 1).trim();
    currentRule[k] = parseInlineArray(v) ?? parseScalar(v);
  }
  flushRule();

  const mode = String(doc.mode).toLowerCase();
  if (!MODES.has(mode)) throw new Error(`egress policy: mode must be "enforce" or "audit" (got "${doc.mode}")`);
  const fallback = String(doc.default).toLowerCase();
  if (!ACTIONS.has(fallback)) throw new Error(`egress policy: default must be "allow" or "deny" (got "${doc.default}")`);

  return {
    version: Number(doc.version) || 1,
    mode,
    default: fallback,
    rules: doc.rules,
    sourcePath,
  };
}

/** Finds `.raytrace/egress.yaml` (or `--egress` / `RAYTRACE_EGRESS_POLICY`). */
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
  const cleanHost = String(host ?? '').trim().toLowerCase().replace(/\.+$/, '');
  if (!pattern || !cleanHost) return false;
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(2);
    return cleanHost.endsWith(`.${suffix}`) && cleanHost.length > suffix.length + 1;
  }
  return cleanHost === pattern;
}

export function matchCidr(cidr, ip) {
  const parsedIp = parseIpv4(ip);
  if (parsedIp === null || !cidr) return false;
  return ((parsedIp & cidr.mask) >>> 0) === cidr.network;
}

function splitDestination(dest) {
  const raw = String(dest ?? '').trim();
  const hostPort = /^([^:\s]+):(\d{1,5})$/.exec(raw);
  const target = hostPort ? hostPort[1] : raw;
  const port = hostPort ? Number(hostPort[2]) : null;
  return parseIpv4(target) !== null ? { host: null, ip: target, port } : { host: target, ip: null, port };
}

/** Evaluates a destination `{ host, ip, port }` against `policy` (first match wins). */
export function evaluateEgress(policy, { host = null, ip = null, port = null } = {}) {
  const destination = host || ip || '';
  for (const rule of policy?.rules ?? []) {
    if (rule.domain && !matchDomain(rule.domain, host)) continue;
    if (rule.cidr && !matchCidr(rule.cidr, ip)) continue;
    if (rule.ports && (port == null || !rule.ports.includes(Number(port)))) continue;
    return {
      destination,
      host,
      ip,
      port,
      action: rule.action,
      mode: policy.mode,
      would_block: rule.action === 'deny',
      enforced: policy.mode === 'enforce' && rule.action === 'deny',
      rule: rule.label,
      source: 'policy',
      reason: rule.reason,
    };
  }
  const fallback = policy?.default ?? 'allow';
  return {
    destination,
    host,
    ip,
    port,
    action: fallback,
    mode: policy?.mode ?? 'enforce',
    would_block: fallback === 'deny',
    enforced: (policy?.mode ?? 'enforce') === 'enforce' && fallback === 'deny',
    rule: 'default',
    source: 'default',
    reason: null,
  };
}

/** Evaluates recorded network/DNS destinations of a tool call against `egressPolicy`. */
export function evaluateCallEgressViolations({ network = [], activityFacts = [], egressPolicy } = {}) {
  if (!egressPolicy) return [];
  const subjects = new Set();
  for (const dest of network ?? []) if (dest) subjects.add(String(dest));
  for (const fact of activityFacts ?? []) {
    if ((fact?.kind === 'network' || fact?.kind === 'dns') && fact?.subject) {
      subjects.add(String(fact.subject));
    }
  }
  const violations = [];
  for (const subject of subjects) {
    const parsed = splitDestination(subject);
    const decision = evaluateEgress(egressPolicy, parsed);
    if (!decision.would_block) continue;
    violations.push({
      destination: subject,
      action: egressPolicy.mode === 'audit' ? 'audit' : 'deny',
      would_block: true,
      enforced: decision.enforced,
      rule: decision.rule,
      reason: decision.reason,
    });
  }
  return violations;
}

/** Converts parsed policy to plain JSON for the sandbox DNS forwarder. */
export const serializeEgressPolicyForVm = (policy) => ({
  version: policy.version,
  mode: policy.mode,
  default: policy.default,
  rules: policy.rules.map((r) => ({
    action: r.action,
    ...(r.domain ? { domain: r.domain } : {}),
    ...(r.cidr ? { cidr: r.cidr.raw } : {}),
    ...(r.ports ? { ports: r.ports } : {}),
    ...(r.reason ? { reason: r.reason } : {}),
  })),
});

export { loadFilePolicy };
