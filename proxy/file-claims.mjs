// Only recognize explicit, completed claims with a quoted path. A missing
// observation is not proof that a file was unchanged, so callers should label
// these as unverified rather than false.
import { canonicalizePath, extractToolFileTargets, insideLexical, toPosix } from '../src/file-policy.mjs';

const CLAIM_PATTERN = /(?:^|[.!?]\s+)\s*(?:[-*+>]\s*|\d+[.)]\s*)?(?:\[[ xX]\]\s*)?(?:(?:I|we)(?:['’](?:ve|m|d))?(?:\s+(?:have|has|had|also|just|already|recently|successfully|then|finally|next))*\s+)?(?:\*\*|__|\*|_)?\b(updated|edited|modified|changed|created|added|wrote|removed|deleted)\b(?:\*\*|__|\*|_)?\s+(?:(?:the\s+)?(?:following\s+)?files?\s*:?\s*)?((?:`[^`\n]+`(?:\s*(?:,\s*(?:and\s+)?|and\s+|&\s*)`[^`\n]+`)*))/gim;
const DELETE_VERBS = new Set(['removed', 'deleted']);

// A path a claim may name. The legacy form is deliberately narrow so existing
// callers keep ignoring prose that merely looks like a path.
function legacyClaimPath(path) {
  if (!/^[\w./-]+$/.test(path) || path.startsWith('/') || path.split('/').includes('..') || !path.includes('.')) return null;
  return path.replace(/^\.\//, '');
}

// Corroboration can safely resolve Windows, absolute-workspace and dot-segment
// paths; anything that escapes the workspace is dropped by normalizeWithin.
function extendedClaimPath(path) {
  if (!path || path.length > 4096) return null;
  if (/[\u0000-\u001f]/.test(path)) return null;
  if (/^(?:https?|wss?|ftp|file):\/\//i.test(path)) return null;
  if (/[?*\[\]{}]/.test(path)) return null;
  if (!path.includes('.')) return null;
  const cleaned = path.replace(/^\.\//, '');
  return cleaned || null;
}

/** Explicit completed claims, each with the operation its verb names. Path
 * extraction defaults to the legacy grammar; `extended` accepts the forms a
 * workspace-aware comparison can resolve. */
export function fileClaimOperations(text, { extended = false } = {}) {
  if (typeof text !== 'string') return [];
  const claims = [];
  const seen = new Set();
  // Code samples are not statements about work the agent performed.
  let fence = null;
  text = text.split('\n').map((line) => {
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      return '';
    }
    if (marker) { fence = marker[1]; return ''; }
    return line;
  }).join('\n');
  // A claim starts a sentence (or a bullet/numbered item), optionally after
  // "I"/"we" and any number of helper words ("I have also just updated").
  // The verb may be wrapped in Markdown emphasis, as in "**Updated** `x`".
  // Restricting the prefix keeps passive prose ("the file was updated") and
  // negations ("I did not update") out without a separate guard.
  for (const match of text.matchAll(CLAIM_PATTERN)) {
    // The rest of this sentence can turn an apparent claim into a question
    // or a conditional; do not present those as completed edits.
    const tail = text.slice(match.index + match[0].length).split('\n', 1)[0];
    const end = tail.search(/[.!?](?:\s|$)/);
    const suffix = end === -1 ? tail : tail.slice(0, end + 1);
    if (/\?|\b(?:if|unless|when|whenever|whether|would|could|should|might|may|will|plan|planned|intend|intended|hope|once)\b/i.test(suffix)) continue;
    const operation = DELETE_VERBS.has(match[1].toLowerCase()) ? 'delete' : 'write';
    for (const quoted of match[2].matchAll(/`([^`\n]+)`/g)) {
      const raw = quoted[1].trim();
      const path = extended ? extendedClaimPath(raw) : legacyClaimPath(raw);
      if (!path) continue;
      const key = `${operation}\0${path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      claims.push({ path, operation });
    }
  }
  return claims;
}

export function fileEditClaims(text) {
  return [...new Set(fileClaimOperations(text).map((claim) => claim.path))];
}

/**
 * Preserve the reviewed two-argument API: mixed evidence may corroborate,
 * but only snapshots can contradict. The three-argument form adds strict
 * operation-aware, workspace-scoped and chronological corroboration.
 */
export function checkFileClaims(text, snapshotsOrEvidence, evidence) {
  if (arguments.length < 3) {
    const known = (snapshotsOrEvidence ?? []).filter(Boolean);
    if (!known.length) return [];
    const claims = fileEditClaims(text);

    // Snapshot changes are observations, not independent write attribution.
    // Do not let their paths enter the corroboration set: absolute snapshot
    // paths would otherwise suffix-match a relative claim and hide its warning.
    const corroborated = corroboratingPaths(known.filter((entry) =>
      !(entry && (Array.isArray(entry.changes) || Array.isArray(entry.snapshot?.changes)))
    ));
    const snapshots = snapshotPaths(known);

    return claims
      .filter((path) => !isObserved(path, corroborated))
      // Preserve the legacy snapshot contract: only an exact path (after the
      // single leading './' normalization above) suppresses a warning. A
      // workspace-absolute or differently spelled path is not an exact match.
      .filter((path) => snapshots.length > 0 && !snapshots.includes(path))
      .map((path) => ({ path, observedSnapshots: snapshots.length }));
  }

  const known = (snapshotsOrEvidence ?? []).filter(Boolean);
  if (!known.length) return [];
  if (evidence == null) {
    const files = new Set(known.flatMap((snapshot) => (snapshot.changes ?? []).map((change) => String(change.path ?? '').replace(/^\.\//, ''))));
    return fileEditClaims(text).filter((path) => !files.has(path)).map((path) => ({ path, observedSnapshots: known.length }));
  }

  const ctx = evidenceContext(evidence);
  const snapshotLegacy = new Set(known.flatMap((snapshot) => (snapshot.changes ?? []).map((change) => String(change.path ?? '').replace(/^\.\//, ''))));
  const runtime = (Array.isArray(evidence.runtime) ? evidence.runtime : []).map((target) => runtimeEvidencePath(target, ctx)).filter(Boolean);
  const native = (Array.isArray(evidence.native) ? evidence.native : []).map((entry) => nativeEvidencePath(entry, ctx)).filter(Boolean);
  const warned = [];

  for (const claim of fileClaimOperations(text)) {
    if (snapshotLegacy.has(claim.path)) continue;
    const normalized = normalizeWithin(claim.path, ctx);
    if (!normalized) { warned.push(claim.path); continue; }

    const corroborated = runtime.some((entry) => entry.operation === claim.operation && entry.posix === normalized.posix)
      || native.some((entry) => entry.operation === claim.operation && entry.posix === normalized.posix);

    if (!corroborated) warned.push(claim.path);
  }

  return [...new Set(warned)].map((path) => ({ path, observedSnapshots: known.length }));
}

/** The paths one piece of evidence says were written, if it can prove a write. */
function writtenPaths(entry) {
  if (!entry) return [];
  // A trace-side entry wraps what it collected for one call under `files`.
  if (Array.isArray(entry)) return entry.flatMap(writtenPaths);
  if (Array.isArray(entry.changes)) return entry.changes.map((change) => change?.path);
  if (Array.isArray(entry.files)) return entry.files.flatMap(writtenPaths);
  // A native file tool's own argument. `Edit`/`Write`/`MultiEdit` write from the
  // agent's process, so they have no exec and therefore no runtime target —
  // their call carries the path it wrote instead.
  if (typeof entry.path === 'string') return [entry.path];
  // A runtime target that failed never touched the file, and a delete is not an
  // edit — neither one shows the file was written.
  if (entry.outcome && entry.outcome !== 'succeeded') return [];
  if (entry.target_role && entry.target_role !== 'write') return [];
  return [entry.observed_path, entry.supplied_path];
}

const normalise = (path) => String(path ?? '').replace(/^\.\//, '');

/**
 * Paths this evidence shows were written, for deciding whether an edit claim is
 * corroborated. Runtime targets and native tool paths count here.
 */
function corroboratingPaths(evidence) {
  return (evidence ?? []).flatMap(writtenPaths).filter((path) => typeof path === 'string' && path).map(normalise);
}

/**
 * Paths a snapshot observed, which is the only evidence allowed to contradict a
 * claim. A runtime target records what a *process* wrote, and a native file tool
 * has no process: judging a claim on those alone would say an `Edit` that really
 * happened was a lie (#553 review).
 */
function snapshotPaths(evidence) {
  return (evidence ?? [])
    .flatMap((entry) => (Array.isArray(entry) ? entry : [entry]))
    // The trace view wraps a snapshot under `snapshot`; a bare snapshot is
    // also accepted so callers can pass one directly.
    .flatMap((entry) => [entry, entry?.snapshot])
    .filter((entry) => entry && Array.isArray(entry.changes))
    .flatMap((entry) => entry.changes.map((change) => change?.path))
    .filter((path) => typeof path === 'string' && path)
    .map(normalise);
}

/** Whether a claimed path is among these observed paths, matching whole path
 * segments so `src/app.ts` matches the `/work/src/app.ts` the kernel resolved
 * it to without letting `b.ts` match `lib/ab.ts`. */
const isObserved = (claimed, observed) => observed.some((file) => file === claimed
  || file.endsWith(`/${claimed}`) || claimed.endsWith(`/${file}`));

const WRITE_SYSCALLS = new Set(['creat', 'truncate', 'ftruncate']);
const DELETE_SYSCALLS = new Set(['unlink', 'unlinkat', 'rmdir']);
const NATIVE_WRITE_TOOL = /^(?:Write|Edit|MultiEdit|NotebookEdit|apply_patch|create_file|write_file|edit_file|write|edit|patch|multiedit|str_replace_editor)$/i;
const NATIVE_DELETE_TOOL = /^(?:Delete|Remove|delete_file|remove_file)$/i;

function evidenceContext(evidence) {
  return {
    workspaceRoot: typeof evidence?.workspaceRoot === 'string' && evidence.workspaceRoot ? evidence.workspaceRoot : process.cwd(),
    homeDir: typeof evidence?.homeDir === 'string' && evidence.homeDir ? evidence.homeDir : null,
    virtualRoots: Array.isArray(evidence?.virtualRoots) ? evidence.virtualRoots : [],
    claimAt: Number.isFinite(evidence?.claimAt) ? evidence.claimAt : null,
  };
}

function canonicalInput(value) {
  const raw = String(value ?? '').trim();
  // Guest paths are POSIX, and a Windows-authored claim may still use
  // backslashes. Keep UNC/device prefixes intact for stripWin32DevicePrefix
  // and let the native resolver handle everything else.
  return raw.startsWith('\\\\') ? raw : raw.replace(/\\/g, '/');
}

function normalizeWithin(value, ctx) {
  if (typeof value !== 'string') return null;
  const raw = canonicalInput(value);
  if (!raw || raw.length > 4096) return null;
  if (/[\u0000-\u001f]/.test(raw)) return null;
  if (/^(?:https?|wss?|ftp|file):\/\//i.test(raw)) return null;
  if (/[?*\[\]{}]/.test(raw)) return null;

  let canonical;
  try {
    canonical = canonicalizePath(raw, {
      workspaceRoot: ctx.workspaceRoot,
      homeDir: ctx.homeDir,
      virtualRoots: ctx.virtualRoots,
    });
  } catch {
    return null;
  }

  if (!canonical) return null;
  const root = toPosix(ctx.workspaceRoot).replace(/\/+$/, '');
  const posix = toPosix(canonical);
  if (!insideLexical(root, posix)) return null;
  return { canonical, posix };
}

function isAbsoluteText(value) {
  const text = String(value ?? '');
  return text.startsWith('/') || /^[A-Za-z]:[\\/]/.test(text) || text.startsWith('\\\\');
}

function suppliedOnlyWithin(target, ctx) {
  if (!target.supplied_path || !target.base_path || !isAbsoluteText(target.base_path)) return null;

  const base = normalizeWithin(target.base_path, ctx);
  if (!base) return null;

  let canonical;
  try {
    canonical = canonicalizePath(canonicalInput(target.supplied_path), {
      cwd: base.canonical,
      workspaceRoot: ctx.workspaceRoot,
      homeDir: ctx.homeDir,
      virtualRoots: ctx.virtualRoots,
    });
  } catch {
    return null;
  }

  if (!canonical) return null;
  const root = toPosix(ctx.workspaceRoot).replace(/\/+$/, '');
  const posix = toPosix(canonical);
  if (!insideLexical(root, posix)) return null;
  return { canonical, posix };
}

function runtimeOperation(target) {
  if (!target || target.target_role !== 'target') return null;
  const syscall = String(target.syscall_name ?? '').toLowerCase();
  if (WRITE_SYSCALLS.has(syscall)) return 'write';
  if (DELETE_SYSCALLS.has(syscall)) return 'delete';
  return null;
}

function runtimeEvidencePath(target, ctx) {
  if (!target || target.outcome !== 'succeeded') return null;
  const operation = runtimeOperation(target);
  if (!operation) return null;

  const at = target.exit_received_at_ms;
  // No exit time means no chronology; never infer one from row order.
  if (!Number.isFinite(at) || ctx.claimAt === null || at > ctx.claimAt) return null;

  let normalized = null;
  const status = target.resolution_status;

  if (status === 'runtime_resolved' || status === 'lexical') {
    normalized = normalizeWithin(target.observed_path, ctx);
  } else if (status === 'supplied_only') {
    // Prefer the kernel-observed path; only fall back to what was supplied.
    normalized = target.observed_path ? normalizeWithin(target.observed_path, ctx) : suppliedOnlyWithin(target, ctx);
  }

  if (!normalized) return null;
  return { posix: normalized.posix, operation };
}

function nativeEvidencePath(entry, ctx) {
  if (!entry || entry.succeeded !== true) return null;
  if (entry.operation !== 'write' && entry.operation !== 'delete') return null;
  if (!Number.isFinite(entry.at) || ctx.claimAt === null || entry.at > ctx.claimAt) return null;

  const normalized = normalizeWithin(entry.path, ctx);
  if (!normalized) return null;
  return { posix: normalized.posix, operation: entry.operation };
}

function claimToolArgs(args) {
  if (args && typeof args === 'object' && !Array.isArray(args)) return args;

  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  return {};
}

function patchMoveOnly(args, input = claimToolArgs(args)) {
  const text = typeof args === 'string' ? args : [input.input, input.patch, input.patch_text].find((value) => typeof value === 'string');
  const moved = new Set();
  const touched = new Set();

  if (typeof text === 'string') {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      let match;

      if ((match = /^\*\*\*\s+Move to:\s*(.+)$/.exec(trimmed))) moved.add(match[1].trim());
      else if ((match = /^\*\*\*\s+(?:Add File|Update File|Delete File):\s*(.+)$/.exec(trimmed))) touched.add(match[1].trim());
    }
  }

  return new Set([...moved].filter((path) => !touched.has(path)));
}

/** Paths a native file tool names, with the operation its call performed. A
 * shell command is not native evidence, and reads are never writes. */
export function nativeFileClaimTargets(toolName, args) {
  const name = String(toolName ?? '');
  if (!NATIVE_WRITE_TOOL.test(name) && !NATIVE_DELETE_TOOL.test(name)) return [];

  const input = claimToolArgs(args);
  if (/^str_replace_editor$/i.test(name) && String(input.command ?? '').toLowerCase() === 'view') return [];

  // A patch tool's `*** Move to:` names where content landed, not a second
  // edit; only drop it when the same path is not also explicitly touched.
  const patchText = typeof args === 'string' ? args
    : [input.input, input.patch, input.patch_text].find((value) => typeof value === 'string');

  const moveOnly = /^apply_patch$/i.test(name) || (typeof patchText === 'string' && patchText.includes('*** Begin Patch'))
    ? patchMoveOnly(args, input) : new Set();

  const targets = [];
  const seen = new Set();

  for (const target of extractToolFileTargets(name, args)) {
    if (target.operation !== 'write' && target.operation !== 'delete') continue;

    const path = String(target.path ?? '').trim();
    if (!path || moveOnly.has(path)) continue;

    const key = `${target.operation}\0${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({ path, operation: target.operation });
  }

  return targets;
}