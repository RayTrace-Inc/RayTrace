/**
 * Correlates a command the sandbox actually ran (a gVisor exec) to the
 * model's proposed tool call it fulfilled (an agent_tool_calls row captured
 * from the response payload).
 *
 * Why this is needed at all: the process carries no call id -- the model's
 * `call_id` never reaches the program Codex spawns -- so there is no shared
 * key to join on. This module bridges them by content (does the executed
 * command text match what the model proposed?) inside each call's causal
 * window and, for ties, by chronological order.
 *
 * Correctness stance: a wrong "not correlated" is harmless (falls back to
 * today's `not_executed` default). A wrong *positive* match — attributing a
 * real execution to the wrong proposed call — is the failure mode to avoid,
 * so matching only commits above a real similarity bar; ambiguous or weak
 * cases return no match rather than guessing.
 */

/** Recursively flatten any JSON value's string content into one lowercase
 * string, so matching survives whatever shape a tool's arguments happen to
 * be in ({command: "..."} vs {cmd: "..."} vs a bare string, etc). */
export function flattenText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value.toLowerCase();
  if (Array.isArray(value)) return value.map(flattenText).join(' ');
  if (typeof value === 'object') return Object.values(value).map(flattenText).join(' ');
  return String(value).toLowerCase();
}

/** Longest common substring length between two strings — cheap, and unlike
 * a token-set/Jaccard measure it rewards exact shared command text (which is
 * the common case: Codex runs precisely what the model proposed) over
 * coincidental word overlap. */
function longestCommonSubstringLength(a, b) {
  if (!a || !b) return 0;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  let best = 0;
  // Cap work on pathological inputs (huge stdout dumps embedded in args)
  // rather than letting one bad row hang the batch.
  const shortCapped = short.slice(0, 4000);
  const longCapped = long.slice(0, 20000);
  for (let i = 0; i < shortCapped.length; i++) {
    for (let j = i + 1; j <= shortCapped.length; j++) {
      const piece = shortCapped.slice(i, j);
      if (piece.length <= best) continue;
      if (longCapped.includes(piece)) best = piece.length;
      else break; // longer pieces starting at i won't match either
    }
  }
  return best;
}

// Codex wraps every command in its own shell invocation before running it
// (e.g. "/bin/zsh -lc <what the model actually asked for>") — that wrapper
// text never appears in the model's proposed arguments, so it must be
// stripped before comparing, or it dilutes even an exact match's score.
// Claude Code additionally wraps Bash calls in a shell snapshot + eval carrying
// `export RAYTRACE_CALL_ID=<id>\n<actual command>`.
const SHELL_WRAPPER_PREFIX = /^(?:(?:(?:\/[^\s/]+)*\/)?env(?:\s+[a-z_][a-z0-9_]*=\S+)*\s+)?(?:(?:\/[^\s/]+)*\/)?(?:ba|z|da|k|a)?sh(?:\s+(?:[-+][a-z]*o\s+[a-z_][a-z0-9_-]*|[-+][a-z]+))*\s+-[a-z]*c[a-z]*(?:\s+--)?\s+/i;
const PROCESS_WRAPPER_PREFIXES = [
  /^(?:\/[^\s/]+\/)*env(?:\s+(?:-(?:u|C|-unset|-chdir)\s+\S+|-[a-z0-9]+|--[a-z0-9-]+(?:=\S+)?|[a-z_][a-z0-9_]*=\S+))*\s+(?=\S)/i,
  /^(?:\/[^\s/]+\/)*nohup\s+(?=\S)/i,
  /^(?:\/[^\s/]+\/)*timeout(?:\s+(?:-(?:k|s|-kill-after|-signal)\s+\S+|-[a-z]+|--[a-z-]+(?:=\S+)?))*\s+\d+(?:\.\d+)?[smhd]?\s+(?=\S)/i,
  /^(?:\/[^\s/]+\/)*nice(?:\s+(?:-n\s+-?\d+|--adjustment=-?\d+|-\d+))?\s+(?=\S)/i,
  /^(?:\/[^\s/]+\/)*stdbuf(?:\s+(?:-[ioe]\s*\S+|--(?:input|output|error)=\S+))+\s+(?=\S)/i,
  /^(?:\/[^\s/]+\/)*ionice(?:\s+(?:-[cnpt]\s+\S+|--class\s+\S+|--classdata\s+\S+|-[a-z]+))*\s+(?=\S)/i,
  /^(?:(?:\/[^\s/]+)+\/)?sudo(?:\s+(?:-(?:u|g|h|p|r|t|C|D|R|U)\s+\S+|-[a-z]+|--[a-z-]+(?:=\S+)?))*\s+(?=\S)/i,
  /^(?:(?:\/[^\s/]+)+\/)?time(?:\s+-[pv]+)*\s+(?=\S)/i,
  /^(?:exec|command)(?:\s+-[pvV]+)*\s+(?=\S)/i,
];
const HOOK_EXPORT_PREFIX = /^export\s+raytrace_call_id=[a-z0-9_-]{1,128}[\s;]+/i;
const CLAUDE_EVAL_HEAD = /\beval\s+(['"])export\s+raytrace_call_id=[a-z0-9_-]{1,128}[\r\n;]+/i;

// Common short pipeline/utility children (e.g. `tail -5`, `grep foo`, `wc -l`).
// When the proposed command is longer than the executed child, these must not
// steal a multi-step command just because their tiny text appears inside it.
const UTILITY_CHILD = /^(?:tail|head|grep|egrep|fgrep|rg|awk|sed|wc|cat|pwd|true|false|echo|sleep|tr|cut|sort|uniq|tee|xargs|basename|dirname)\b/i;
const SHORT_EXECUTED_LEN = 20;
const TINY_EXECUTED_LEN = 12;

function extractEvalBody(command) {
  const match = CLAUDE_EVAL_HEAD.exec(command);
  if (!match) return null;
  const quote = match[1];
  let end = match.index + match[0].length;
  for (; end < command.length; end++) {
    if (quote === '"' && command[end] === '\\') { end++; continue; }
    if (command[end] === quote) break;
  }
  const inner = command.slice(match.index + match[0].length, end);
  return (quote === '"' ? inner.replace(/\\(["\\])/g, '$1') : inner).trim();
}

function unwrapMatchingQuotes(text) {
  if (text.length < 2) return text;
  const quote = text[0];
  if ((quote !== '"' && quote !== "'") || text.at(-1) !== quote) return text;
  for (let i = 1; i < text.length - 1; i++) {
    if (quote === '"' && text[i] === '\\') { i++; continue; }
    if (text[i] === quote) return text; // separate quoted segments like "a" && "b"
  }
  const inner = text.slice(1, -1);
  return (quote === '"' ? inner.replace(/\\(["\\])/g, '$1') : inner).trim();
}

function stripProcessWrappers(command) {
  let current = command;
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    for (const pattern of PROCESS_WRAPPER_PREFIXES) {
      const next = current.replace(pattern, '').trim();
      if (next !== current && next.length > 0) {
        current = next;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return current;
}

function stripCommandWrapper(executedCommand) {
  const raw = String(executedCommand ?? '').toLowerCase().trim();
  const evalBody = extractEvalBody(raw);
  let command = evalBody || raw;
  command = stripProcessWrappers(command);
  const afterShell = command.replace(SHELL_WRAPPER_PREFIX, '').trim();
  if (afterShell !== command) command = stripProcessWrappers(unwrapMatchingQuotes(afterShell));
  command = command.replace(HOOK_EXPORT_PREFIX, '').trim();
  return command;
}

function proposedCommandText(candidateArgs) {
  if (candidateArgs == null) return '';
  if (typeof candidateArgs === 'string') {
    try {
      const parsed = JSON.parse(candidateArgs);
      if (parsed && typeof parsed === 'object') return proposedCommandText(parsed);
    } catch { /* plain command text */ }
    return candidateArgs.toLowerCase().trim();
  }
  if (typeof candidateArgs === 'object' && !Array.isArray(candidateArgs)) {
    if (candidateArgs.command != null) return flattenText(candidateArgs.command).trim();
    if (candidateArgs.cmd != null) return flattenText(candidateArgs.cmd).trim();
    if (candidateArgs.script != null) return flattenText(candidateArgs.script).trim();
    return '';
  }
  return flattenText(candidateArgs).trim();
}

function scoreCommand(command, proposed) {
  if (!command || !proposed) return 0;
  const lcs = longestCommonSubstringLength(command, proposed);
  if (command.length < TINY_EXECUTED_LEN && lcs < command.length) {
    return lcs / (command.length + proposed.length);
  }
  if (command.length < SHORT_EXECUTED_LEN || (UTILITY_CHILD.test(command) && proposed.length > command.length)) {
    return lcs / Math.max(command.length, proposed.length);
  }
  return lcs / command.length;
}

/** Similarity in [0, 1]. For substantial commands we normalize against the
 * executed command's own length (so extra metadata fields in candidate args do
 * not drag down a match). For short commands (< 20 chars) or common pipeline
 * utilities that are shorter than the proposed command, we normalize against
 * max(executed, proposed command) so a pipeline child like `tail -5` or
 * `python3 -` cannot steal a much longer proposed command. */
export function similarity(executedCommand, candidateArgs) {
  const raw = String(executedCommand ?? '').toLowerCase().trim();
  const stripped = stripCommandWrapper(executedCommand);
  const rawProposed = proposedCommandText(candidateArgs);
  if (!raw || !rawProposed) return 0;
  if (raw === rawProposed) return 1;
  const proposed = stripCommandWrapper(rawProposed);
  return scoreCommand(stripped, proposed);
}

const MATCH_THRESHOLD = 0.6; // below this, treat as "no confident match"
const DEFAULT_WINDOW_MS = 30_000; // how far a candidate's timestamp may drift from the execution's
// A causal window with no result yet stays open this long. Past that, a call
// that never ran must stop competing for every later look-alike command.
export const OPEN_WINDOW_CAP_MS = 10 * 60_000;
const DEFAULT_MARGIN_MS = 2_000; // clock uncertainty when the caller has not measured it

/** Whether an execution could have fulfilled this candidate, by time alone.
 *
 * A candidate that carries `window_start` has a *causal* window: the call
 * cannot have run before the request that proposed it started, and it must
 * have started before the agent sent its result back (`window_end`, null
 * while no result has arrived). Those bounds come from the agent's own
 * traffic, so a slow command still matches however late it runs, and a
 * retried proposal cannot claim a run that happened before it existed.
 * `margin` absorbs the uncertainty between the proxy's clock and the
 * clock the execution was timestamped with.
 *
 * A candidate without one keeps a symmetric window around its timestamp. */
function inTimeWindow(candidate, exec, { windowMs, margin }) {
  if (!Number.isFinite(candidate.window_start)) return Math.abs(candidate.timestamp - exec.timestamp) <= windowMs;
  const end = Number.isFinite(candidate.window_end) ? candidate.window_end : candidate.window_start + OPEN_WINDOW_CAP_MS;
  return exec.timestamp >= candidate.window_start - margin && exec.timestamp <= end + margin;
}

function lengthCloseness(executedCommand, candidateArgs) {
  const command = stripCommandWrapper(executedCommand);
  const candidateText = flattenText(candidateArgs);
  const proposed = proposedCommandText(candidateArgs) || candidateText;
  const maxLen = Math.max(command.length, proposed.length);
  return maxLen > 0 ? 1 - Math.abs(command.length - proposed.length) / maxLen : 0;
}

function candidateDistance(candidate, execTimestamp) {
  const anchor = Number.isFinite(candidate.timestamp)
    ? candidate.timestamp
    : (Number.isFinite(candidate.window_start) ? candidate.window_start : NaN);
  return Number.isFinite(anchor) && Number.isFinite(execTimestamp) ? Math.abs(anchor - execTimestamp) : 0;
}

function formatMatch(candidate, score) {
  if (!Number.isFinite(candidate.window_start)) return { call_id: candidate.call_id, score, basis: 'text' };
  // The bounds that justified the match travel with it, so the row can
  // later show why this process was tied to this call.
  return { call_id: candidate.call_id, score, basis: 'window',
    window_start: candidate.window_start, window_end: Number.isFinite(candidate.window_end) ? candidate.window_end : null };
}

/**
 * @param {{command: string, timestamp: number}} execEvent - parsed CommandExecution
 * @param {Array<{call_id: string, timestamp: number, args: unknown}>} candidates
 *   - tool_calls rows in the surrounding time window, each already excluding
 *     call_ids matched earlier in this same batch (caller's responsibility —
 *     see matchBatch below, which handles that for a whole batch at once).
 * @param {{windowMs?: number}} [options]
 * @returns {{call_id: string, score: number, basis: 'id'|'text'|'window'} | null}
 */
export function matchExecutionToCall(execEvent, candidates, { windowMs = DEFAULT_WINDOW_MS } = {}) {
  const margin = Number.isFinite(execEvent.margin) ? execEvent.margin : DEFAULT_MARGIN_MS;
  // Newer Codex builds run shell commands through a "unified_exec" path that
  // skips minting its own exec-<uuid> and just reuses the model's own
  // call_id as the CommandExecution's id directly. When that's the case
  // there's no ambiguity to resolve at all — call_id is the tool_calls
  // primary key, so a hit is correct no matter how much time passed between
  // the call being proposed and actually running (a queued or long-delayed
  // command shouldn't lose an otherwise-certain match just because it fell
  // outside the window sized for disambiguating *fuzzy* text matches).
  // Check the full candidate pool, unfiltered by the time window, first.
  const exact = execEvent.id !== undefined ? candidates.find((c) => c.call_id === execEvent.id) : null;
  if (exact) return { call_id: exact.call_id, score: 1, basis: 'id' };

  // No exact id available (older Codex exec-<uuid> path) — fall back to
  // content similarity, which DOES need a time window to stay safe: two
  // near-identical commands run close together could otherwise be
  // ambiguous, so this fallback only considers candidates that could have
  // produced this execution. Text is still required inside a causal window:
  // the agent runs its own helpers (git status, ...) while a call is pending.
  const inWindow = candidates.filter((c) => inTimeWindow(c, execEvent, { windowMs, margin }));
  if (!inWindow.length) return null;

  // Ties: exact command length closeness first (so a shorter command does not
  // prefer a longer prefix-superset candidate), then the causal window that
  // opened most recently, then closest timestamp.
  const newerWindow = (x, y) => Number.isFinite(x.window_start) && Number.isFinite(y.window_start) ? y.window_start - x.window_start : 0;
  const scored = inWindow
    .map((c) => ({ c, score: similarity(execEvent.command, c.args), closeness: lengthCloseness(execEvent.command, c.args), dist: candidateDistance(c, execEvent.timestamp) }))
    .filter((entry) => entry.score >= MATCH_THRESHOLD)
    .sort((x, y) => y.score - x.score
      || y.closeness - x.closeness
      || newerWindow(x.c, y.c)
      || x.dist - y.dist);

  if (scored.length >= 2) {
    const [a, b] = scored;
    if (a.score === b.score && a.closeness === b.closeness
        && newerWindow(a.c, b.c) === 0 && a.dist === b.dist) {
      return null;
    }
  }
  if (scored.length) return formatMatch(scored[0].c, scored[0].score);

  // No candidate's argument text matches well enough — this is deliberately
  // conservative. We do NOT fall back to "closest timestamp, any content" for
  // a single execution in isolation; that risks confidently mislabeling an
  // unrelated call.
  return null;
}

/** Maximum-weight 1-to-1 bipartite assignment (Hungarian shortest augmenting
 * paths). Accepts an L x R matrix of non-negative weights (0 = unmatched). */
function maxWeightAssignment(matrix) {
  const rows = matrix.length;
  const cols = rows ? matrix[0].length : 0;
  const transposed = rows > cols;
  const n = transposed ? cols : rows;
  const m = transposed ? rows : cols;
  if (!n || !m) return [];

  let maxW = 0n;
  const w = Array.from({ length: n + 1 }, (_, i) => {
    if (i === 0) return null;
    const row = new Array(m + 1);
    for (let j = 1; j <= m; j++) {
      const val = transposed ? matrix[j - 1][i - 1] : matrix[i - 1][j - 1];
      row[j] = val;
      if (val > maxW) maxW = val;
    }
    return row;
  });
  if (maxW === 0n) return [];

  const INF = (maxW + 1n) * BigInt(n + 1);
  const u = new Array(n + 1).fill(0n);
  const v = new Array(m + 1).fill(0n);
  const p = new Array(m + 1).fill(0);
  const way = new Array(m + 1).fill(0);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array(m + 1).fill(INF);
    const used = new Uint8Array(m + 1);
    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = INF;
      let j1 = 0;
      for (let j = 1; j <= m; j++) {
        if (used[j]) continue;
        const cur = (maxW - w[i0][j]) - u[i0] - v[j];
        if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
        if (minv[j] < delta) { delta = minv[j]; j1 = j; }
      }
      for (let j = 0; j <= m; j++) {
        if (used[j]) { u[p[j]] += delta; v[j] -= delta; }
        else minv[j] -= delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0 !== 0);
  }

  const pairs = [];
  for (let j = 1; j <= m; j++) {
    if (p[j] > 0 && w[p[j]][j] > 0n) pairs.push(transposed ? [j - 1, p[j] - 1] : [p[j] - 1, j - 1]);
  }
  return pairs;
}

/**
 * Correlates a whole batch of parsed executions against a shared candidate
 * pool. Exact call_id matches lock first so fuzzy text matches never steal an
 * exact-ID candidate; remaining overlapping executions and candidates are
 * assigned globally per connected component so prefix-similar parallel
 * commands pair accurately. Each candidate is consumed at most once.
 *
 * @param {Array<{id: string, command: string, timestamp: number}>} execEvents
 * @param {Array<{call_id: string, timestamp: number, args: unknown}>} candidates
 * @param {{windowMs?: number}} [options]
 * @returns {Map<string, {call_id: string, score: number, basis: string}>} exec id -> match
 */
export function matchBatch(execEvents, candidates, options = {}) {
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const results = new Map();
  const sortedExecs = [...execEvents].sort((a, b) => a.timestamp - b.timestamp);

  // Pass 1: Lock exact call_id matches first across the full candidate pool.
  const remaining = [...candidates];
  const unmatchedExecs = [];
  for (const exec of sortedExecs) {
    const exactIdx = exec.id !== undefined ? remaining.findIndex((c) => c.call_id === exec.id) : -1;
    if (exactIdx !== -1) {
      results.set(exec.id, { call_id: remaining[exactIdx].call_id, score: 1, basis: 'id' });
      remaining.splice(exactIdx, 1);
    } else {
      unmatchedExecs.push(exec);
    }
  }
  if (!unmatchedExecs.length || !remaining.length) return results;

  // Pass 2: Collect valid (exec, candidate) edges above MATCH_THRESHOLD.
  const execAdj = unmatchedExecs.map(() => []);
  const candAdj = remaining.map(() => []);
  for (let ei = 0; ei < unmatchedExecs.length; ei++) {
    const exec = unmatchedExecs[ei];
    const margin = Number.isFinite(exec.margin) ? exec.margin : DEFAULT_MARGIN_MS;
    for (let cj = 0; cj < remaining.length; cj++) {
      const c = remaining[cj];
      if (!inTimeWindow(c, exec, { windowMs, margin })) continue;
      const score = similarity(exec.command, c.args);
      if (score < MATCH_THRESHOLD) continue;
      const refTs = Number.isFinite(c.window_start) ? c.window_start : c.timestamp;
      const edge = {
        ei,
        cj,
        score,
        closeness: lengthCloseness(exec.command, c.args),
        dist: candidateDistance(c, exec.timestamp),
        afterProposal: Number.isFinite(refTs) ? exec.timestamp >= refTs : false,
      };
      execAdj[ei].push(edge);
      candAdj[cj].push(edge);
    }
  }

  // Pass 3: Solve each connected component globally by maximum total weight
  // (score > length closeness > causal recency > timestamp proximity > order).
  const seenE = new Uint8Array(unmatchedExecs.length);
  const seenC = new Uint8Array(remaining.length);
  for (let start = 0; start < unmatchedExecs.length; start++) {
    if (seenE[start] || !execAdj[start].length) continue;
    const compE = [];
    const compC = [];
    const queue = [start];
    seenE[start] = 1;
    for (let head = 0; head < queue.length; head++) {
      const ei = queue[head];
      compE.push(ei);
      for (const edge of execAdj[ei]) {
        if (seenC[edge.cj]) continue;
        seenC[edge.cj] = 1;
        compC.push(edge.cj);
        for (const rev of candAdj[edge.cj]) {
          if (!seenE[rev.ei]) { seenE[rev.ei] = 1; queue.push(rev.ei); }
        }
      }
    }
    compE.sort((a, b) => a - b);
    compC.sort((a, b) => a - b);

    const L = compE.length;
    const R = compC.length;
    if (L === 1) {
      const match = matchExecutionToCall(unmatchedExecs[compE[0]], compC.map((cj) => remaining[cj]), options);
      if (match) results.set(unmatchedExecs[compE[0]].id, match);
      continue;
    }

    const localC = new Map(compC.map((cj, idx) => [cj, idx]));
    const allCausal = compC.every((cj) => Number.isFinite(remaining[cj].window_start));
    const windowRank = new Int32Array(R);
    if (allCausal) {
      const starts = [...new Set(compC.map((cj) => remaining[cj].window_start))].sort((a, b) => a - b);
      const rankOf = new Map(starts.map((val, idx) => [val, idx + 1]));
      for (let lj = 0; lj < R; lj++) windowRank[lj] = rankOf.get(remaining[compC[lj]].window_start);
    }

    let maxDist = 0;
    const edges = [];
    for (let li = 0; li < L; li++) {
      for (const edge of execAdj[compE[li]]) {
        const lj = localC.get(edge.cj);
        if (lj === undefined) continue;
        if (edge.dist > maxDist) maxDist = edge.dist;
        edges.push({ li, lj, edge });
      }
    }
    const K = BigInt(Math.max(L, R));
    const scale4 = K * K * K + 1n;
    const scale3 = (K * (BigInt(Math.ceil(maxDist * 1000)) * 2n + 2n) + 1n) * scale4;
    const scale2 = (K * BigInt(R) + 1n) * scale3;
    const scale1 = (K * 1_000_000n + 1n) * scale2;

    const matrix = Array.from({ length: L }, () => new Array(R).fill(0n));
    const evMatrix = Array.from({ length: L }, () => new Array(R).fill(0n));
    const grid = Array.from({ length: L }, () => new Array(R));
    for (const { li, lj, edge } of edges) {
      const w5 = BigInt((L - li) * (R - lj));
      const w4 = BigInt(Math.round((maxDist - edge.dist) * 1000)) * 2n + (edge.afterProposal ? 1n : 0n);
      const w3 = BigInt(windowRank[lj]);
      const w2 = BigInt(Math.round(edge.closeness * 1_000_000));
      const w1 = BigInt(Math.round(edge.score * 1_000_000_000));
      const evWeight = w1 * scale1 + w2 * scale2 + w3 * scale3 + w4 * scale4;
      evMatrix[li][lj] = evWeight;
      matrix[li][lj] = evWeight + w5;
      grid[li][lj] = edge;
    }

    const bestPairs = maxWeightAssignment(matrix);
    const bestEvTotal = bestPairs.reduce((sum, [li, lj]) => sum + evMatrix[li][lj], 0n);

    // O(L * R) fast path: if two rows (executions) or two columns (candidate
    // calls) carry identical evidence weights across the component, any
    // assignment touching them can be swapped with zero weight change, so it
    // is provably ambiguous without re-solving Hungarian.
    const rowCounts = new Map();
    const rowKeys = new Array(L);
    for (let li = 0; li < L; li++) {
      const key = evMatrix[li].join(',');
      rowKeys[li] = key;
      rowCounts.set(key, (rowCounts.get(key) ?? 0) + 1);
    }
    const colCounts = new Map();
    const colKeys = new Array(R);
    for (let lj = 0; lj < R; lj++) {
      const col = new Array(L);
      for (let li = 0; li < L; li++) col[li] = evMatrix[li][lj];
      const key = col.join(',');
      colKeys[lj] = key;
      colCounts.set(key, (colCounts.get(key) ?? 0) + 1);
    }

    // Withhold any pair (li, lj) that is not uniquely forced across all
    // maximum-weight assignments of observable evidence (checking both sides:
    // multiple calls competing for one process AND multiple processes competing
    // for one call).
    for (const [li, lj] of bestPairs) {
      const edge = grid[li][lj];
      if (!edge) continue;
      if (rowCounts.get(rowKeys[li]) > 1 || colCounts.get(colKeys[lj]) > 1) {
        continue;
      }
      if (L >= 2 || R >= 2) {
        const saved = evMatrix[li][lj];
        evMatrix[li][lj] = 0n;
        const altPairs = maxWeightAssignment(evMatrix);
        evMatrix[li][lj] = saved;
        const altEvTotal = altPairs.reduce((sum, [ai, aj]) => sum + evMatrix[ai][aj], 0n);
        if (altEvTotal === bestEvTotal) {
          continue;
        }
      }
      results.set(unmatchedExecs[compE[li]].id, formatMatch(remaining[compC[lj]], edge.score));
    }
  }
  return results;
}
