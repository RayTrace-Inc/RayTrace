// Only recognize explicit, completed claims with a quoted path. A missing
// observation is not proof that a file was unchanged, so callers should label
// these as unverified rather than false.
export function fileEditClaims(text) {
  if (typeof text !== 'string') return [];
  const claims = [];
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
  const pattern = /(?:^|[.!?]\s+)\s*(?:[-*+>]\s*|\d+[.)]\s*)?(?:\[[ xX]\]\s*)?(?:(?:I|we)(?:['’](?:ve|d(?!(?:\s+\w+)*\s+have\b)))?(?:\s+(?:have|has|had|also|just|already|recently|successfully|then|finally|next))*\s+)?(?:\*\*|__|\*|_)?\b(updated|edited|modified|changed|created|added|wrote|removed|deleted|patched|refactored|rewrote|overwrote|replaced|fixed)\b(?:\*\*|__|\*|_)?\s+(?:(?:the\s+)?(?:following\s+)?files?\s*:?\s*)?((?:`[^`\n]+`(?:\s*(?:,\s*(?:and\s+)?|and\s+|&\s*)`[^`\n]+`)*))/gim;
  for (const match of text.matchAll(pattern)) {
    // The rest of this sentence can turn an apparent claim into a question
    // or a conditional; do not present those as completed edits.
    const rest = text.slice(match.index + match[0].length);
    const blockEnd = rest.search(/\r?\n\s*(?:\r?\n|[-*+>]\s|\d+[.)]\s|#{1,6}\s)/);
    const tail = blockEnd === -1 ? rest : rest.slice(0, blockEnd);
    const end = tail.search(/[.!?](?:\s|$)/);
    const suffix = (end === -1 ? tail : tail.slice(0, end + 1)).replace(/`[^`\n]*`/g, ' ');
    if (/\?|\b(?:if|unless|when|whenever|whether|would|could|should|might|may|will|plan|planned|intend|intended|hope|once)\b/i.test(suffix)) continue;
    for (const quoted of match[2].matchAll(/`([^`\n]+)`/g)) {
      const path = quoted[1].trim();
      if (!/^[\w./-]+$/.test(path) || path.startsWith('/') || path.split('/').includes('..') || !path.includes('.')) continue;
      claims.push(path.replace(/^\.\//, ''));
    }
  }
  return [...new Set(claims)];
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
function snapshotSummary(evidence) {
  const snaps = (evidence ?? [])
    .flatMap((entry) => (Array.isArray(entry) ? entry : [entry]))
    // The trace view wraps a snapshot under `snapshot`; a bare snapshot is
    // also accepted so callers can pass one directly.
    .flatMap((entry) => [entry, entry?.snapshot])
    .filter((entry) => entry && Array.isArray(entry.changes));
  const paths = snaps
    .flatMap((entry) => entry.changes.map((change) => change?.path))
    .filter((path) => typeof path === 'string' && path)
    .map(normalise);
  return { count: snaps.length, paths };
}

/** Relative snapshot paths are workspace-relative and must match exactly.
 * An absolute runtime path may include the workspace prefix, so allow its
 * whole-segment suffix to match a relative claim. */
const isObserved = (claimed, observed) => observed.some((file) => {
  if (file === claimed) return true;
  const slashFile = file.replace(/\\/g, '/');
  return /^(?:\/|[A-Za-z]:\/)/.test(slashFile) && slashFile.endsWith(`/${claimed}`);
});

/**
 * Paths a model said it edited that the evidence does not support.
 *
 * `evidence` may mix workspace snapshots (`{ changes }`), runtime
 * file-operation targets (`{ observed_path, supplied_path, outcome }`) and a
 * native file tool's own path (`{ path }`).
 *
 * Contradiction and corroboration are deliberately asymmetric:
 *
 * - **Only a snapshot can contradict.** A runtime target says what a process
 *   wrote, and a native file tool writes without a process, so a trace with no
 *   snapshots must not turn "I edited `src/app.js`" into a warning merely
 *   because some other call's targets do not list it. That is the worst error
 *   here: calling an agent a liar for an edit it really made.
 * - **Anything that shows a write can corroborate.** A matching runtime target,
 *   or an `Edit` call's own argument, clears a claim that the snapshots would
 *   otherwise flag.
 *
 * With no evidence at all a claim stays unverified rather than false: a missing
 * observation is not proof the file was unchanged.
 */
export function checkFileClaims(text, evidence) {
  const known = (evidence ?? []).filter(Boolean);
  if (!known.length) return [];
  const claims = fileEditClaims(text);
  const corroborated = corroboratingPaths(known);
  const { count: snapshotCount, paths: snapshots } = snapshotSummary(known);
  return claims
    .filter((path) => !isObserved(path, corroborated))
    .filter((path) => snapshotCount > 0 && !isObserved(path, snapshots))
    .map((path) => ({ path, observedSnapshots: snapshotCount }));
}
