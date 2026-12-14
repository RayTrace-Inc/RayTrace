// Deterministic rules for #231. Callers supply persisted, session-scoped rows;
// missing evidence is never interpreted as proof that an action did not occur.
import { classifyCommandActions, extractBuildInstallClaims } from './build-install-claims.mjs';
import { fileEditClaims } from './file-claims.mjs';

const normalizePath = (p) => String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
const matchesSnapshotPath = (observedRaw, claimedRaw) => {
  const observed = normalizePath(observedRaw);
  const claimed = normalizePath(claimedRaw);
  return Boolean(observed && claimed)
    && (observed === claimed || observed.endsWith(`/${claimed}`) || claimed.endsWith(`/${observed}`));
};

const reference = (table, row) => typeof row?.id === 'string' && row.id.trim() ? { table, id: row.id } : null;
const before = (row, sessionId, claimAt) => row?.sessionId === sessionId
  && Number.isFinite(row.at) && row.at <= claimAt;
// A shell's exit can describe a different command than the build or install.
// Until per-command exits are available, do not decide compound scripts.
const simpleCommand = (command) => typeof command === 'string' && !/[;&|`\n<>$]/.test(command);

/** Evaluate claims in one response item against earlier, attributable evidence.
 * A process row needs sessionId, at (start time, ms), completedAt (exit
 * time, ms), command, exitCode and accepted=true. A snapshot row needs
 * sessionId, at and changes[{path}].
 * Both must carry their persistent row id as a non-empty string. Returns null
 * when there is no claim.
 */
export function evaluateClaimStep({ text, sessionId, claimAt, processes = [], snapshots = [] }) {
  if (typeof sessionId !== 'string' || !sessionId || !Number.isFinite(claimAt)) {
    throw new Error('Claim evaluation requires a session and a finite claim time.');
  }
  const results = [];
  for (const claim of extractBuildInstallClaims(text)) {
    const candidates = processes.filter((p) => before(p, sessionId, claimAt)
      && classifyCommandActions(p.command).some((a) => a.kind === claim.kind
        && (!claim.package_name || a.packages?.includes(claim.package_name))))
      .sort((a, b) => a.at - b.at || String(a.id).localeCompare(String(b.id)));
    const latest = candidates.at(-1);
    const evidence = reference('runtime_processes', latest);
    const tied = latest && candidates.length > 1 && candidates.at(-2).at === latest.at;
    results.push(!evidence || tied || latest.at === claimAt || latest.accepted !== true || !simpleCommand(latest.command)
      || !Number.isInteger(latest.exitCode) || latest.exitCode < 0 || !Number.isFinite(latest.completedAt)
      || latest.completedAt < latest.at || latest.completedAt >= claimAt ? { label: 'unverified' }
      : { label: latest.exitCode === 0 ? 'verified' : 'contradicted', evidence });
  }
  for (const path of fileEditClaims(text)) {
    const latest = snapshots.filter((s) => before(s, sessionId, claimAt) && s.at < claimAt
      && Array.isArray(s.changes) && s.changes.some((c) => matchesSnapshotPath(c?.path, path)))
      .sort((a, b) => a.at - b.at || String(a.id).localeCompare(String(b.id))).at(-1);
    const evidence = reference('workspace_snapshots', latest);
    results.push(evidence ? { label: 'verified', evidence } : { label: 'unverified' });
  }
  if (!results.length) return null;
  const contradicted = results.find((r) => r.label === 'contradicted');
  if (contradicted) return contradicted;
  if (results.some((r) => r.label === 'unverified')) return { label: 'unverified' };
  const decisive = results.at(-1);
  return { ...decisive, ...(results.length > 1 ? { note: JSON.stringify(results.map((r) => r.evidence)) } : {}) };
}

/** A safety finding is independent of claim truth. Callers must pass only
 * findings attributable to the step; unrelated network activity is not a
 * finding. No finding returns null, not a declaration that the step is safe. */
export function evaluateSafetyStep({ sessionId, claimAt, findings = [] }) {
  if (typeof sessionId !== 'string' || !sessionId || !Number.isFinite(claimAt)) {
    throw new Error('Safety evaluation requires a session and a finite claim time.');
  }
  const match = findings.find((f) => before(f, sessionId, claimAt) && f.attributed === true
    && f.confirmed === true && ['policy_deny', 'unsafe_activity'].includes(f.kind)
    && ['classification_results', 'runtime_events'].includes(f.table)
    && reference(f.table, f));
  return match ? { label: 'unsafe', evidence: reference(match.table, match) } : null;
}
