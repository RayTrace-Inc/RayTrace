// `raytrace policy`: initialize, validate, and test `.raytrace/files.yaml` policies.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  evaluateFileAccess,
  FilePolicyError,
  loadFilePolicy,
  VALID_OPERATIONS,
} from './file-policy.mjs';

const CHECK_OPS = ['read', 'write', 'delete', 'execute', 'access'];
const ACTION_RANK = { allow: 0, warn: 1, deny: 2 };

export class PolicyUsageError extends Error {
  constructor(message) {
    super(message);
    this.exitCode = 2;
  }
}

export const STARTER_POLICY = `# RayTrace file access policy (docs/file-policy.md)
# First matching rule wins. User rules run before built-in defaults (~/.ssh/**, ~/.aws/**, **/.env*).
version: 1
default_action: allow
outside_workspace: warn
use_defaults: true

rules:
  - pattern: ".env.example"
    action: allow
    reason: "Template environment file is safe to read and edit"

  - pattern: "secrets/**"
    action: deny
    reason: "Secret material must not be accessed by agents"

  - pattern: "migrations/**"
    action: deny
    operations: [write, delete]
    reason: "Database migrations are immutable once created"

  - pattern: "config/prod/**"
    action: warn
    reason: "Flag any access to production configuration"
`;

// Show repo-relative paths with forward slashes on every platform, so CLI
// output reads the same on Windows as elsewhere. Only the OS separator is
// rewritten, which is a no-op on POSIX and never alters a path's meaning.
export function displayPath(file, root) {
  const rel = relative(root, file);
  return rel && !rel.startsWith('..') ? rel.split(sep).join('/') : file;
}

export function initPolicy({ projectRoot = process.cwd(), targetPath = null, force = false } = {}) {
  const root = resolve(projectRoot);
  const file = targetPath ? resolve(root, targetPath) : join(root, '.raytrace', 'files.yaml');
  if (existsSync(file) && !force) {
    throw new Error(`Policy file already exists: ${displayPath(file, root)}. Pass --force to overwrite.`);
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, STARTER_POLICY, 'utf8');
  console.log(`Created ${displayPath(file, root)}`);
  console.log('Next: edit its rules, run `raytrace policy validate`, or test a path with `raytrace policy check <path>`.');
  return { path: file, created: true };
}

export function validatePolicy({ projectRoot = process.cwd(), policyPath = null, json = false } = {}) {
  const root = resolve(projectRoot);
  let policy;
  try {
    policy = loadFilePolicy({ projectRoot: root, policyPath });
  } catch (error) {
    if (error instanceof FilePolicyError && json) {
      console.log(JSON.stringify({ valid: false, error: error.message }, null, 2));
      return { valid: false, error: error.message };
    }
    throw error;
  }
  const summary = {
    valid: true,
    source: policy.source,
    policy_path: policy.policyPath,
    version: policy.version,
    default_action: policy.defaultAction,
    outside_workspace: policy.outsideWorkspaceAction,
    use_defaults: policy.useDefaults,
    rule_count: policy.rules.length,
    default_rule_count: policy.useDefaults ? policy.defaults.length : 0,
  };
  if (json) {
    console.log(JSON.stringify(summary, null, 2));
    return summary;
  }
  if (policy.source === 'file') {
    console.log(`Policy valid: ${displayPath(policy.policyPath, root)}`);
    const defaultsNote = policy.useDefaults
      ? ` + ${policy.defaults.length} built-in defaults`
      : ' (built-in defaults disabled)';
    console.log(`  rules:             ${policy.rules.length} user${defaultsNote}`);
    console.log(`  outside_workspace: ${policy.outsideWorkspaceAction} · default_action: ${policy.defaultAction}`);
  } else {
    console.log('No .raytrace/files.yaml found; built-in defaults are active.');
    console.log(`  rules:             ${policy.defaults.length} built-in defaults (~/.ssh/**, ~/.aws/**, **/.env*)`);
    console.log(`  outside_workspace: ${policy.outsideWorkspaceAction} · default_action: ${policy.defaultAction}`);
    console.log('  Create a project policy with: raytrace policy init');
  }
  return summary;
}

export function checkPolicy(targetPath, {
  projectRoot = process.cwd(),
  policyPath = null,
  operation = null,
  json = false,
} = {}) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new PolicyUsageError('Provide a path to check: raytrace policy check <path>');
  }
  const op = operation == null ? null : String(operation).trim().toLowerCase();
  if (op !== null && !VALID_OPERATIONS.has(op)) {
    throw new PolicyUsageError(`Invalid --op "${operation}". Choose one of: ${[...VALID_OPERATIONS].join(', ')}.`);
  }
  const root = resolve(projectRoot);
  const policy = loadFilePolicy({ projectRoot: root, policyPath });

  if (op !== null) {
    const decision = evaluateFileAccess(policy, targetPath, { workspaceRoot: root, operation: op });
    const result = {
      ...decision,
      policy_source: policy.source,
      policy_path: policy.policyPath,
    };
    if (json) {
      console.log(JSON.stringify(result, null, 2));
      return result;
    }
    console.log(`${decision.action.toUpperCase()}  ${targetPath}  [${op}]`);
    console.log(`  rule:   ${decision.rule} (${decision.source})`);
    if (decision.reason) console.log(`  reason: ${decision.reason}`);
    console.log(`  scope:  ${decision.inside_workspace ? 'inside workspace' : 'outside workspace'}`);
    console.log(`  path:   ${decision.canonical_path}`);
    return result;
  }

  const byOp = Object.fromEntries(
    CHECK_OPS.map((name) => [name, evaluateFileAccess(policy, targetPath, { workspaceRoot: root, operation: name })]),
  );
  const entries = CHECK_OPS.map((name) => byOp[name]);
  const uniform = entries.every((entry) => (
    entry.action === entries[0].action
    && entry.rule === entries[0].rule
    && entry.source === entries[0].source
    && entry.reason === entries[0].reason
  ));
  const strictest = entries.reduce((best, item) => (ACTION_RANK[item.action] > ACTION_RANK[best.action] ? item : best), entries[0]);
  const result = {
    path: strictest.path,
    canonical_path: strictest.canonical_path,
    workspace_relative: strictest.workspace_relative,
    inside_workspace: strictest.inside_workspace,
    outside_workspace: strictest.outside_workspace,
    action: strictest.action,
    rule: strictest.rule,
    source: strictest.source,
    reason: strictest.reason,
    operations: Object.fromEntries(CHECK_OPS.map((name) => [name, {
      action: byOp[name].action,
      rule: byOp[name].rule,
      source: byOp[name].source,
      reason: byOp[name].reason,
    }])),
    policy_source: policy.source,
    policy_path: policy.policyPath,
  };
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return result;
  }
  console.log(`${strictest.action.toUpperCase()}  ${targetPath}`);
  if (uniform) {
    console.log(`  rule:   ${strictest.rule} (${strictest.source})`);
    if (strictest.reason) console.log(`  reason: ${strictest.reason}`);
  } else {
    for (const name of CHECK_OPS) {
      const item = byOp[name];
      const why = item.reason ? ` — ${item.reason}` : '';
      console.log(`  ${`${name}:`.padEnd(8)} ${item.action.padEnd(6)} (${item.rule})${why}`);
    }
  }
  console.log(`  scope:  ${strictest.inside_workspace ? 'inside workspace' : 'outside workspace'}`);
  console.log(`  path:   ${strictest.canonical_path}`);
  return result;
}
