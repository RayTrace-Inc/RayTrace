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
  const pattern = /(?:^|[.!?]\s+)\s*(?:[-*+>]\s*|\d+[.)]\s*)?(?:\[[ xX]\]\s*)?(?:(?:I|we)(?:['’](?:ve|m|d))?(?:\s+(?:have|has|had|also|just|already|recently|successfully|then|finally|next))*\s+)?(?:\*\*|__|\*|_)?\b(updated|edited|modified|changed|created|added|wrote|removed|deleted)\b(?:\*\*|__|\*|_)?\s+(?:(?:the\s+)?(?:following\s+)?files?\s*:?\s*)?((?:`[^`\n]+`(?:\s*(?:,\s*(?:and\s+)?|and\s+|&\s*)`[^`\n]+`)*))/gim;
  for (const match of text.matchAll(pattern)) {
    // The rest of this sentence can turn an apparent claim into a question
    // or a conditional; do not present those as completed edits.
    const tail = text.slice(match.index + match[0].length).split('\n', 1)[0];
    const end = tail.search(/[.!?](?:\s|$)/);
    const suffix = end === -1 ? tail : tail.slice(0, end + 1);
    if (/\?|\b(?:if|unless|when|whenever|whether|would|could|should|might|may|will|plan|planned|intend|intended|hope|once)\b/i.test(suffix)) continue;
    for (const quoted of match[2].matchAll(/`([^`\n]+)`/g)) {
      const path = quoted[1].trim();
      if (!/^[\w./-]+$/.test(path) || path.startsWith('/') || path.split('/').includes('..') || !path.includes('.')) continue;
      claims.push(path.replace(/^\.\//, ''));
    }
  }
  return [...new Set(claims)];
}

/** The paths a piece of evidence says were written, from either a workspace
 * snapshot (`changes`) or a runtime file-operation target (`observed_path` /
 * `supplied_path`). `deleted` targets never count: a delete is not an edit, so
 * a claim about editing that path is still unverified. */
function observedPaths(entry) {
  if (!entry) return [];
  // A trace-side entry wraps the targets it collected for one call under
  // `files`; a bare list of targets is flattened so every shape reaches the
  // same code.
  if (Array.isArray(entry)) return entry.flatMap(observedPaths);
  if (Array.isArray(entry.files)) return entry.files.flatMap(observedPaths);
  if (Array.isArray(entry.changes)) return entry.changes.map((change) => change?.path);
  // A runtime target that failed never touched the file, and a delete is not
  // an edit — either way the claim about that path is still unverified.
  if (entry.outcome && entry.outcome !== 'succeeded') return [];
  if (entry.target_role && entry.target_role !== 'write') return [];
  return [entry.observed_path, entry.supplied_path];
}

/**
 * Paths a model said it edited but no evidence shows were written.
 *
 * `evidence` may mix workspace snapshots (`{ changes }`) and runtime
 * file-operation targets (`{ observed_path, supplied_path, outcome }`), which
 * is what the trace view holds. Snapshots were once the only accepted proof,
 * so a sandbox that recorded file operations but took no snapshot could never
 * corroborate — or contradict — a claim, and every edit claim went unchecked
 * (#553). Both are evidence of a write; neither is required.
 */
export function checkFileClaims(text, evidence) {
  const known = (evidence ?? []).filter(Boolean);
  // Without any evidence we have nothing to compare against, and a missing
  // observation is not proof the file was unchanged.
  if (!known.length) return [];
  const files = known.flatMap(observedPaths)
    .filter((path) => typeof path === 'string' && path)
    .map((path) => path.replace(/^\.\//, ''));
  // A runtime target reports both the path the call supplied and the resolved
  // path the kernel saw, and one can be absolute while the other is relative.
  // A claimed path matches when it is either of those, or when it ends on a
  // whole-segment suffix of them (`src/app.ts` vs `/work/src/app.ts`). Comparing
  // the tails by whole segments keeps `b.ts` from matching `lib/ab.ts`.
  const observed = (claimed) => files.some((file) => file === claimed
    || file.endsWith(`/${claimed}`) || claimed.endsWith(`/${file}`));
  return fileEditClaims(text).filter((path) => !observed(path)).map((path) => ({ path, observedSnapshots: known.length }));
}
