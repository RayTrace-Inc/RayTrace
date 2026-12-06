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

export function checkFileClaims(text, snapshots) {
  const known = snapshots.filter(Boolean);
  // Without any snapshots we have no evidence to compare against.
  if (!known.length) return [];
  const files = new Set(known.flatMap((snapshot) => (snapshot.changes ?? []).map((change) => String(change.path ?? '').replace(/^\.\//, ''))));
  return fileEditClaims(text).filter((path) => !files.has(path)).map((path) => ({ path, observedSnapshots: known.length }));
}
