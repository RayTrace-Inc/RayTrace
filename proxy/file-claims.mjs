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
 * Whether an edit claim is corroborated by a snapshot or a native file tool.
 * Evidence may only clear a claim, never create one, so a trace with no
 * snapshots produces no warnings.
 *
 * One API for every caller: snapshots are the only evidence that can contradict.
 * Both kinds match by whole path segments, so `src/app.js` observes `app.js`
 * without letting `b.js` match `lib/ab.js`.
 */
export function checkFileClaims(text, snapshots = [], evidence = null) {
  const known = (snapshots ?? []).filter(Boolean);
  if (!known.length) return [];

  const ctx = evidenceContext(evidence);
  const observedSnapshots = snapshotPaths(known);
  const native = (Array.isArray(evidence?.native) ? evidence.native : [])
    .map((entry) => nativeEvidencePath(entry, ctx)).filter(Boolean);
  const warned = [];

  for (const claim of fileClaimOperations(text)) {
    const claimPath = normalise(claim.path);
    if (isObserved(claimPath, observedSnapshots)) continue;

    // An unnormalizable legacy claim keeps its warning: without a workspace
    // path there is nothing evidence could safely be compared against.
    const normalized = normalizeWithin(claim.path, ctx);
    if (!normalized) { warned.push(claim.path); continue; }

    const corroborated = native.some((entry) => entry.operation === claim.operation && isObserved(claimPath, [entry.posix]));
    if (!corroborated) warned.push(claim.path);
  }

  return [...new Set(warned)].map((path) => ({ path, observedSnapshots: known.length }));
}

const normalise = (path) => toPosix(path)
  .trim()
  .replace(/^(?:\.\/)+/, '')
  .replace(/\/\.(?=\/|$)/g, '');

/**
 * Paths a snapshot observed. A snapshot is the only kind of evidence allowed to
 * contradict a claim; it and the claim are compared by whole path segments.
 */
function snapshotPaths(snapshots) {
  return (snapshots ?? [])
    .flatMap((snapshot) => (Array.isArray(snapshot.changes) ? snapshot.changes : []))
    .map((change) => change?.path)
    .filter((path) => typeof path === 'string' && path)
    .map(normalise);
}

/** Whether a claimed path is among these observed paths, matching whole path
 * segments so `src/app.ts` matches the `/work/src/app.ts` the kernel resolved
 * it to without letting `b.ts` match `lib/ab.ts`. */
const isObserved = (claimed, observed) => observed.some((file) => file === claimed
  || file.endsWith(`/${claimed}`) || claimed.endsWith(`/${file}`));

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
