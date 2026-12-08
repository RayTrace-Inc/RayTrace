// `raytrace policy`: create, validate and test `.raytrace/files.yaml` policies
// from the terminal. The sandbox enforces the same file access policy at run
// time (src/file-policy.mjs, src/file-policy-enforce.mjs); this command is
// what a reviewer or CI runs before trusting a policy: does it parse, what is
// it set to, and what would it decide for a path?
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  DEFAULT_RULES,
  FilePolicyError,
  VALID_OPERATIONS,
  evaluateFileAccess,
  loadFilePolicy,
} from './file-policy.mjs';

/** Bad arguments or a refused action: the caller shows usage, exit code 2. */
export class PolicyUsageError extends Error {
  constructor(message) {
    super(message);
    this.exitCode = 2;
  }
}

/** A starter policy that parses as-is and shows the shape of every key. */
export const STARTER_POLICY = `# RayTrace file access policy — docs/file-policy.md
# First matching rule wins. User rules run before the built-in defaults
# (~/.ssh/**, ~/.aws/**, **/.env*). Actions: allow | warn | deny.
version: 1
default_action: allow
outside_workspace: warn
use_defaults: true

rules:
  - pattern: ".env.example"
    action: allow
    reason: "Template environment files are safe to edit"

  - pattern: "secrets/**"
    action: deny
    reason: "Secret material must not be touched by agents"

  - pattern: "**/*.pem"
    action: deny
    operations: [read, execute]
    reason: "Private keys are not readable by agents"
`;

/**
 * Write a starter `.raytrace/files.yaml`. Refuses to overwrite an existing
 * policy unless `force` is set, so an init in the wrong directory cannot
 * destroy the project's rules.
 */
export function initPolicy({ targetPath = null, force = false, projectRoot = process.cwd() } = {}) {
  const file = targetPath ? resolve(projectRoot, targetPath) : join(projectRoot, '.raytrace', 'files.yaml');
  const existed = existsSync(file);
  if (existed && !force) throw new PolicyUsageError(`${file} already exists. Pass --force to overwrite it.`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, STARTER_POLICY);
  return { path: file, created: !existed, overwritten: existed };
}

/** The active policy and its effective settings, or why it does not parse. */
export function describePolicy({ policyPath = null, projectRoot = process.cwd(), env = process.env } = {}) {
  const policy = loadFilePolicy({ policyPath, projectRoot, env });
  return {
    valid: true,
    source: policy.source,
    path: policy.policyPath ?? null,
    version: policy.version ?? 1,
    default_action: policy.defaultAction,
    outside_workspace: policy.outsideWorkspaceAction,
    use_defaults: policy.useDefaults !== false,
    rules: policy.rules.length,
    builtin_rules: policy.useDefaults !== false ? (policy.defaults ?? DEFAULT_RULES).length : 0,
  };
}

/** Validate a policy: a parse failure is reported, never thrown at the CLI. */
export function validatePolicy(options = {}) {
  try {
    return describePolicy(options);
  } catch (error) {
    if (error instanceof FilePolicyError) return { valid: false, error: error.message };
    throw error;
  }
}

/**
 * One path against the active policy. `operation` narrows rules that list
 * `operations`. The decision carries the matched rule, the reason and the
 * canonical path, so a CI log says exactly why a path was refused.
 */
export function checkPolicy(targetPath, { operation = null, policyPath = null, projectRoot = process.cwd(), env = process.env } = {}) {
  if (!targetPath || typeof targetPath !== 'string') throw new PolicyUsageError('A path is required.');
  if (operation != null && !VALID_OPERATIONS.has(operation)) {
    throw new PolicyUsageError(`Unknown operation "${operation}". Expected one of: ${[...VALID_OPERATIONS].join(', ')}.`);
  }
  const policy = loadFilePolicy({ policyPath, projectRoot, env });
  const decision = evaluateFileAccess(policy, targetPath, {
    operation,
    workspaceRoot: projectRoot,
    homeDir: env?.HOME ?? null,
  });
  return {
    path: targetPath,
    canonical_path: decision.canonical_path,
    policy: policy.source === 'file' ? policy.policyPath : 'built-in defaults',
    action: decision.action,
    rule: decision.rule,
    source: decision.source,
    reason: decision.reason,
    operation: decision.operation ?? operation,
    inside_workspace: decision.inside_workspace,
  };
}
