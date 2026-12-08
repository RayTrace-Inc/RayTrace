/**
 * Correlates a command the sandbox actually ran (a gVisor exec) to the
 * model's proposed tool call it fulfilled (an agent_tool_calls row captured
 * from the response payload).
 *
 * Why this is needed at all: the process carries no call id -- the model's
 * `call_id` never reaches the program Codex spawns -- so there is no shared
 * key to join on. This module bridges them by content (does the executed
 * command text match what the model proposed?) inside each call's causal
 * window and, for ties, by length closeness, causal recency, and time order.
 *
 * Correctness stance: a wrong "not correlated" is harmless (falls back to
 * today's `not_executed` default). A wrong *positive* match — attributing a
 * real execution to the wrong proposed call — is the failure mode to avoid,
 * so matching only commits above a real similarity bar; ambiguous or weak
 * cases return no match rather than guessing.
 */

const SHORT_CAP = 4000;
const LONG_CAP = 20000;
const MAX_EXACT_COMPONENT = 250;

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

/**
 * Linear-time Suffix Automaton (Blumer et al.) for exact Longest Common
 * Substring queries in O(N + M) time and O(N) space.
 *
 * Uses cache-local flat Int32Arrays for states and edges (total edges in a SAM
 * of length N are strictly <= 3N - 4) plus an O(1) ASCII lookup table on root
 * state 0, spilling an individual non-root state to a Map only if its out-
 * degree exceeds 16. This achieves zero heap-object overhead on typical ASCII
 * commands while preserving worst-case O(N + M) on high-alphabet Unicode text.
 */
class SuffixAutomaton {
  constructor(str) {
    const n = str.length;
    const maxStates = Math.max(2, n * 2);
    const maxEdges = Math.max(8, n * 3 + 4);
    const len = new Int32Array(maxStates);
    const link = new Int32Array(maxStates);
    const head = new Int32Array(maxStates).fill(-1);
    const deg = new Uint16Array(maxStates);
    const rootAscii = new Int32Array(128).fill(-1);
    const eChar = new Int32Array(maxEdges);
    const eTo = new Int32Array(maxEdges);
    const eNext = new Int32Array(maxEdges);
    let overflow = null;
    link[0] = -1;
    let size = 1;
    let edgeCount = 0;
    let last = 0;

    const promote = (s) => {
      if (!overflow) overflow = new Array(maxStates);
      const map = new Map();
      for (let e = head[s]; e !== -1; e = eNext[e]) map.set(eChar[e], eTo[e]);
      overflow[s] = map;
      head[s] = -2;
      return map;
    };

    const getEdge = (s, c) => {
      if (s === 0 && c < 128) return rootAscii[c];
      const h = head[s];
      if (h === -2) {
        const v = overflow[s].get(c);
        return v === undefined ? -1 : v;
      }
      for (let e = h; e !== -1; e = eNext[e]) {
        if (eChar[e] === c) return eTo[e];
      }
      return -1;
    };

    const addEdge = (s, c, to) => {
      if (s === 0 && c < 128) { rootAscii[c] = to; return; }
      const h = head[s];
      if (h === -2) { overflow[s].set(c, to); return; }
      if (deg[s] >= 16) { promote(s).set(c, to); return; }
      const idx = edgeCount++;
      eChar[idx] = c;
      eTo[idx] = to;
      eNext[idx] = h;
      head[s] = idx;
      deg[s] += 1;
    };

    const redirectEdge = (s, c, from, to) => {
      if (s === 0 && c < 128) {
        if (rootAscii[c] === from) { rootAscii[c] = to; return true; }
        return false;
      }
      const h = head[s];
      if (h === -2) {
        if (overflow[s].get(c) === from) { overflow[s].set(c, to); return true; }
        return false;
      }
      for (let e = h; e !== -1; e = eNext[e]) {
        if (eChar[e] === c) {
          if (eTo[e] === from) { eTo[e] = to; return true; }
          return false;
        }
      }
      return false;
    };

    for (let i = 0; i < n; i++) {
      const c = str.charCodeAt(i);
      const cur = size++;
      len[cur] = len[last] + 1;
      let p = last;
      while (p !== -1 && getEdge(p, c) === -1) {
        addEdge(p, c, cur);
        p = link[p];
      }
      if (p === -1) {
        link[cur] = 0;
      } else {
        const q = getEdge(p, c);
        if (len[p] + 1 === len[q]) {
          link[cur] = q;
        } else {
          const clone = size++;
          len[clone] = len[p] + 1;
          link[clone] = link[q];
          const qh = head[q];
          if (qh === -2) {
            overflow[clone] = new Map(overflow[q]);
            head[clone] = -2;
          } else {
            for (let e = qh; e !== -1; e = eNext[e]) {
              const idx = edgeCount++;
              eChar[idx] = eChar[e];
              eTo[idx] = eTo[e];
              eNext[idx] = head[clone];
              head[clone] = idx;
            }
            deg[clone] = deg[q];
          }
          while (p !== -1 && redirectEdge(p, c, q, clone)) {
            p = link[p];
          }
          link[q] = clone;
          link[cur] = clone;
        }
      }
      last = cur;
    }

    this.len = len;
    this.link = link;
    this.head = head;
    this.rootAscii = rootAscii;
    this.eChar = eChar;
    this.eTo = eTo;
    this.eNext = eNext;
    this.overflow = overflow;
  }

  longestCommonSubstring(other) {
    const { len, link, head, rootAscii, eChar, eTo, eNext, overflow } = this;
    let state = 0;
    let curLen = 0;
    let best = 0;

    for (let i = 0; i < other.length; i++) {
      const c = other.charCodeAt(i);
      while (state !== 0) {
        let next = -1;
        const h = head[state];
        if (h === -2) {
          const v = overflow[state].get(c);
          if (v !== undefined) next = v;
        } else {
          for (let e = h; e !== -1; e = eNext[e]) {
            if (eChar[e] === c) { next = eTo[e]; break; }
          }
        }
        if (next !== -1) {
          state = next;
          curLen += 1;
          if (curLen > best) best = curLen;
          break;
        }
        state = link[state];
        curLen = len[state];
      }
      if (state === 0) {
        let next = c < 128 ? rootAscii[c] : -1;
        if (next === -1 && c >= 128) {
          const h0 = head[0];
          if (h0 === -2) {
            const v = overflow[0].get(c);
            if (v !== undefined) next = v;
          } else {
            for (let e = h0; e !== -1; e = eNext[e]) {
              if (eChar[e] === c) { next = eTo[e]; break; }
            }
          }
        }
        if (next !== -1) {
          state = next;
          curLen = 1;
          if (1 > best) best = 1;
        }
      }
    }
    return best;
  }
}

/** Longest common substring length between two strings — rewards exact shared
 * command text (the common case: Codex runs precisely what the model proposed)
 * over coincidental word overlap. Uses an O(M) native fast-path for exact
 * containment and an O(N + M) Suffix Automaton otherwise. */
function longestCommonSubstringLength(a, b, lazySam = null) {
  if (!a || !b) return 0;
  // Cap work on pathological inputs (huge stdout dumps embedded in args)
  // rather than letting one bad row dominate memory or latency.
  const aIsShorter = a.length <= b.length;
  const short = aIsShorter ? a : b;
  const long = aIsShorter ? b : a;
  const shortCapped = short.length > SHORT_CAP ? short.slice(0, SHORT_CAP) : short;
  const longCapped = long.length > LONG_CAP ? long.slice(0, LONG_CAP) : long;

  // Common case: the shorter string appears verbatim inside the longer one.
  if (longCapped.includes(shortCapped)) return shortCapped.length;
  if (shortCapped.length <= 1) return 0;

  // When neither string was truncated, reuse a lazily built SAM on `a` across
  // all comparisons for the same execution (LCS is symmetric).
  if (lazySam && a.length <= SHORT_CAP && b.length <= LONG_CAP) {
    if (!lazySam.sam) lazySam.sam = new SuffixAutomaton(a);
    return lazySam.sam.longestCommonSubstring(b);
  }
  return new SuffixAutomaton(shortCapped).longestCommonSubstring(longCapped);
}

// Codex wraps every command in its own shell invocation before running it
// (e.g. "/bin/zsh -lc <what the model actually asked for>") — that wrapper
// text never appears in the model's proposed arguments, so it must be
// stripped before comparing, or it dilutes even an exact match's score.
// Claude Code additionally wraps Bash calls in a shell snapshot + eval carrying
// `export RAYTRACE_CALL_ID=<id>\n<actual command>`.
const SHELL_WRAPPER_PREFIX = /^\/bin\/(?:zsh|bash|sh)\s+-[a-z]+\s+/i;
const HOOK_EXPORT_PREFIX = /^export\s+raytrace_call_id=[a-z0-9_-]{1,128}[\s;]+/i;
const CLAUDE_EVAL_MARKER = /\beval\s+(['"])export\s+raytrace_call_id=[a-z0-9_-]{1,128}[\r\n;]+([\s\S]*?)\1/i;

// Common short pipeline/utility children (e.g. `tail -5`, `grep foo`, `wc -l`).
// When the proposed command is longer than the executed child, these must not
// steal a multi-step command just because their tiny text appears inside it.
const UTILITY_CHILD = /^(?:tail|head|grep|egrep|fgrep|rg|awk|sed|wc|cat|pwd|true|false|echo|sleep|tr|cut|sort|uniq|tee|xargs|basename|dirname)\b/i;
const SHORT_EXECUTED_LEN = 20;
const TINY_EXECUTED_LEN = 12;

function stripCommandWrapper(executedCommand) {
  let command = String(executedCommand ?? '').toLowerCase().trim();
  const evalMatch = CLAUDE_EVAL_MARKER.exec(command);
  if (evalMatch) return evalMatch[2].trim();
  command = command.replace(SHELL_WRAPPER_PREFIX, '').trim();
  command = command.replace(HOOK_EXPORT_PREFIX, '').trim();
  return command;
}

function proposedCommandText(candidateArgs) {
  if (candidateArgs == null) return '';
  if (typeof candidateArgs === 'string') return candidateArgs.toLowerCase().trim();
  if (typeof candidateArgs === 'object' && !Array.isArray(candidateArgs)) {
    if (candidateArgs.command != null) return flattenText(candidateArgs.command).trim();
    if (candidateArgs.cmd != null) return flattenText(candidateArgs.cmd).trim();
  }
  return flattenText(candidateArgs).trim();
}

function scorePrepared(command, isUtility, candidateText, proposed, lazySam = null) {
  if (!command || !candidateText) return 0;
  const lcs = longestCommonSubstringLength(command, candidateText, lazySam);
  if (command.length < TINY_EXECUTED_LEN && lcs < command.length) {
    return lcs / (command.length + proposed.length);
  }
  if (command.length < SHORT_EXECUTED_LEN || (isUtility && proposed.length > command.length)) {
    return lcs / Math.max(command.length, proposed.length);
  }
  return lcs / command.length;
}

/** Symmetric length closeness in [0, 1] used only as a tie-breaker when two
 * candidates achieve the exact same similarity score (e.g. an executed command
 * that is an exact prefix of a longer overlapping command). Identical proposed
 * commands tie cleanly and fall through to causal recency and time proximity. */
function lengthCloseness(commandLen, proposedLen) {
  const maxLen = Math.max(commandLen, proposedLen);
  return maxLen > 0 ? 1 - Math.abs(commandLen - proposedLen) / maxLen : 0;
}

/** Similarity in [0, 1]. For substantial commands we normalize against the
 * executed command's own length (so extra metadata fields in candidate args do
 * not drag down a match). For short commands (< 20 chars) or common pipeline
 * utilities that are shorter than the proposed command, we normalize against
 * max(executed, proposed command) so a pipeline child like `tail -5` or
 * `python3 -` cannot steal a much longer proposed command. */
export function similarity(executedCommand, candidateArgs) {
  const command = stripCommandWrapper(executedCommand);
  const candidateText = flattenText(candidateArgs);
  if (!command || !candidateText) return 0;
  const proposed = proposedCommandText(candidateArgs) || candidateText;
  return scorePrepared(command, UTILITY_CHILD.test(command), candidateText, proposed);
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

function candidateDistance(candidate, execTimestamp) {
  const anchor = Number.isFinite(candidate.timestamp)
    ? candidate.timestamp
    : (Number.isFinite(candidate.window_start) ? candidate.window_start : NaN);
  return Number.isFinite(anchor) && Number.isFinite(execTimestamp) ? Math.abs(anchor - execTimestamp) : 0;
}

function formatMatch(candidate, score) {
  if (!Number.isFinite(candidate.window_start)) {
    return { call_id: candidate.call_id, score, basis: 'text' };
  }
  // The bounds that justified the match travel with it, so the row can
  // later show why this process was tied to this call.
  return {
    call_id: candidate.call_id,
    score,
    basis: 'window',
    window_start: candidate.window_start,
    window_end: Number.isFinite(candidate.window_end) ? candidate.window_end : null,
  };
}

function isBetterSingle(cand, best) {
  if (!best) return true;
  if (cand.score !== best.score) return cand.score > best.score;
  if (cand.closeness !== best.closeness) return cand.closeness > best.closeness;
  if (Number.isFinite(cand.c.window_start) && Number.isFinite(best.c.window_start)
      && cand.c.window_start !== best.c.window_start) {
    return cand.c.window_start > best.c.window_start;
  }
  if (cand.dist !== best.dist) return cand.dist < best.dist;
  return false;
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
  if (execEvent.id !== undefined) {
    const exact = candidates.find((c) => c.call_id === execEvent.id);
    if (exact) return { call_id: exact.call_id, score: 1, basis: 'id' };
  }

  // No exact id available (older Codex exec-<uuid> path) — fall back to
  // content similarity, which DOES need a time window to stay safe: two
  // near-identical commands run close together could otherwise be
  // ambiguous, so this fallback only considers candidates that could have
  // produced this execution. Text is still required inside a causal window:
  // the agent runs its own helpers (git status, ...) while a call is pending.
  const command = stripCommandWrapper(execEvent.command);
  if (!command) return null;
  const isUtility = UTILITY_CHILD.test(command);
  const lazySam = { sam: null };
  let best = null;

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (!inTimeWindow(c, execEvent, { windowMs, margin })) continue;
    const candidateText = flattenText(c.args);
    if (!candidateText) continue;
    const proposed = proposedCommandText(c.args) || candidateText;
    const score = scorePrepared(command, isUtility, candidateText, proposed, lazySam);
    if (score < MATCH_THRESHOLD) continue;
    const entry = {
      c,
      score,
      closeness: lengthCloseness(command.length, proposed.length),
      dist: candidateDistance(c, execEvent.timestamp),
    };
    if (isBetterSingle(entry, best)) best = entry;
  }

  if (best) return formatMatch(best.c, best.score);

  // No candidate's argument text matches well enough — this is deliberately
  // conservative. We do NOT fall back to "closest timestamp, any content" for
  // a single execution in isolation; that risks confidently mislabeling an
  // unrelated call.
  return null;
}

/** Min-heap ordered by `item.hi` ascending, backing the O((E + C) log C)
 * interval sweep-line so expired candidate windows drop out in O(log C). */
class EndMinHeap {
  constructor() {
    this.items = [];
  }

  get size() {
    return this.items.length;
  }

  peek() {
    return this.items[0];
  }

  push(item) {
    const a = this.items;
    let i = a.length;
    a.push(item);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (a[parent].hi <= item.hi) break;
      a[i] = a[parent];
      i = parent;
    }
    a[i] = item;
  }

  pop() {
    const a = this.items;
    const top = a[0];
    const last = a.pop();
    if (a.length > 0) {
      let i = 0;
      const n = a.length;
      while (true) {
        const left = (i << 1) + 1;
        const right = left + 1;
        let smallest = i;
        if (left < n && a[left].hi < a[smallest].hi) smallest = left;
        if (right < n && a[right].hi < a[smallest].hi) smallest = right;
        if (smallest === i) break;
        a[i] = a[smallest];
        i = smallest;
      }
      a[i] = last;
    }
    return top;
  }
}

/**
 * Exact Maximum-Weight Bipartite Matching via 1-indexed Kuhn-Munkres /
 * Jonker-Volgenant shortest augmenting paths in O(min(L, R)^2 * max(L, R)).
 *
 * Uses arbitrary-precision BigInt weights (>= 0n, where 0n denotes a forbidden
 * edge / unmatched option) so dual potential updates never suffer floating-
 * point drift and strict lexicographic tie-breaking holds across all tiers.
 *
 * @param {number} rows
 * @param {number} cols
 * @param {(row: number, col: number) => bigint} weightAt
 * @returns {Array<[number, number]>}
 */
function maxWeightBipartiteMatching(rows, cols, weightAt) {
  const transposed = rows > cols;
  const n = transposed ? cols : rows;
  const m = transposed ? rows : cols;
  if (n === 0 || m === 0) return [];

  let maxW = 0n;
  const weights = new Array(n + 1);
  for (let i = 1; i <= n; i++) {
    const row = new Array(m + 1);
    for (let j = 1; j <= m; j++) {
      const w = transposed ? weightAt(j - 1, i - 1) : weightAt(i - 1, j - 1);
      row[j] = w;
      if (w > maxW) maxW = w;
    }
    weights[i] = row;
  }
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
      const rowW = weights[i0];
      const ui0 = u[i0];
      for (let j = 1; j <= m; j++) {
        if (used[j]) continue;
        const cur = (maxW - rowW[j]) - ui0 - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= m; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const pairs = [];
  for (let j = 1; j <= m; j++) {
    const i = p[j];
    if (i > 0 && weights[i][j] > 0n) {
      pairs.push(transposed ? [j - 1, i - 1] : [i - 1, j - 1]);
    }
  }
  return pairs;
}

/**
 * Solves one connected component of overlapping (exec, candidate) edges.
 *
 * Hierarchy encoded strictly via BigInt scales so no lower tier can ever
 * overpower an upper tier across the entire component:
 *   1. Sum of similarity scores (because 2 * MATCH_THRESHOLD = 1.2 > 1.0,
 *      this also maximizes matched pairs when parallel commands overlap).
 *   2. Length closeness (prefers exact command length over prefix containment).
 *   3. Causal recency (`window_start` rank when all candidates are causal).
 *   4. Timestamp proximity (minimizes total |candidate.timestamp - exec.timestamp|).
 *   5. Rearrangement-inequality monotone order `(L - ei) * (R - cj)` when timestamps tie.
 */
function solveComponent(compExecs, compCands, execAdj, prepExecs, prepCands, results) {
  const L = compExecs.length;
  const R = compCands.length;

  // Fast-path: 1 execution -> pick the single best candidate directly.
  if (L === 1) {
    const ei = compExecs[0];
    let best = null;
    for (const edge of execAdj[ei]) {
      const candEntry = prepCands[edge.cj];
      const entry = { c: candEntry.c, score: edge.score, closeness: edge.closeness, dist: edge.dist };
      if (isBetterSingle(entry, best)) best = entry;
    }
    if (best) results.set(prepExecs[ei].exec.id, formatMatch(best.c, best.score));
    return;
  }

  // Fast-path: 1 candidate -> pick the single best execution directly.
  if (R === 1) {
    const cj = compCands[0];
    const cand = prepCands[cj].c;
    let bestEdge = null;
    for (let li = 0; li < L; li++) {
      const ei = compExecs[li];
      for (const edge of execAdj[ei]) {
        if (edge.cj !== cj) continue;
        if (!bestEdge
            || edge.score > bestEdge.score
            || (edge.score === bestEdge.score && edge.closeness > bestEdge.closeness)
            || (edge.score === bestEdge.score && edge.closeness === bestEdge.closeness && edge.dist < bestEdge.dist)) {
          bestEdge = edge;
        }
      }
    }
    if (bestEdge) results.set(prepExecs[bestEdge.ei].exec.id, formatMatch(cand, bestEdge.score));
    return;
  }

  // Map global indices to compact local indices [0..L-1] and [0..R-1].
  const localCand = new Map();
  for (let lj = 0; lj < R; lj++) localCand.set(compCands[lj], lj);

  // Rank distinct `window_start` values 1..R when all candidates in the
  // component carry causal windows (matching `newerWindow` semantics).
  const windowRanks = new Int32Array(R);
  const allCausal = compCands.every((cj) => Number.isFinite(prepCands[cj].c.window_start));
  if (allCausal) {
    const uniqueStarts = [...new Set(compCands.map((cj) => prepCands[cj].c.window_start))].sort((a, b) => a - b);
    const rankByStart = new Map(uniqueStarts.map((val, idx) => [val, idx + 1]));
    for (let lj = 0; lj < R; lj++) {
      windowRanks[lj] = rankByStart.get(prepCands[compCands[lj]].c.window_start);
    }
  }

  // Collect component edges and compute strict BigInt tier scales.
  let maxDist = 0;
  const edgeList = [];
  for (let li = 0; li < L; li++) {
    const ei = compExecs[li];
    for (const edge of execAdj[ei]) {
      const lj = localCand.get(edge.cj);
      if (lj === undefined) continue;
      if (edge.dist > maxDist) maxDist = edge.dist;
      edgeList.push({ li, lj, edge });
    }
  }

  const K = BigInt(Math.max(L, R));
  const maxDistUs = BigInt(Math.ceil(maxDist * 1000)) + 1n;
  const scale4 = K * K * K + 1n;
  const scale3 = (K * maxDistUs + 1n) * scale4;
  const scale2 = (K * BigInt(R) + 1n) * scale3;
  const scale1 = (K * 1_000_000n + 1n) * scale2;

  const computeWeight = (li, lj, edge) => {
    const w5 = BigInt((L - li) * (R - lj));
    const w4 = BigInt(Math.round((maxDist - edge.dist) * 1000));
    const w3 = BigInt(windowRanks[lj]);
    const w2 = BigInt(Math.round(edge.closeness * 1_000_000));
    const w1 = BigInt(Math.round(edge.score * 1_000_000_000));
    return w1 * scale1 + w2 * scale2 + w3 * scale3 + w4 * scale4 + w5;
  };

  let pairs;
  if (Math.min(L, R) <= MAX_EXACT_COMPONENT) {
    const matrix = new Array(L);
    for (let li = 0; li < L; li++) matrix[li] = new Array(R).fill(0n);
    const edgeGrid = new Array(L);
    for (let li = 0; li < L; li++) edgeGrid[li] = new Array(R);
    for (const item of edgeList) {
      matrix[item.li][item.lj] = computeWeight(item.li, item.lj, item.edge);
      edgeGrid[item.li][item.lj] = item.edge;
    }
    pairs = maxWeightBipartiteMatching(L, R, (li, lj) => matrix[li][lj]);
    for (const [li, lj] of pairs) {
      const edge = edgeGrid[li][lj];
      if (!edge) continue;
      results.set(prepExecs[compExecs[li]].exec.id, formatMatch(prepCands[compCands[lj]].c, edge.score));
    }
  } else {
    // Defensive O(|E| log |E|) fallback for pathological >250x250 dense bursts.
    const weighted = edgeList.map((item) => ({ ...item, weight: computeWeight(item.li, item.lj, item.edge) }));
    weighted.sort((a, b) => (a.weight < b.weight ? 1 : a.weight > b.weight ? -1 : 0));
    const usedL = new Uint8Array(L);
    const usedR = new Uint8Array(R);
    for (const item of weighted) {
      if (usedL[item.li] || usedR[item.lj]) continue;
      usedL[item.li] = 1;
      usedR[item.lj] = 1;
      results.set(prepExecs[compExecs[item.li]].exec.id, formatMatch(prepCands[compCands[item.lj]].c, item.edge.score));
    }
  }
}

/**
 * Correlates a whole batch of parsed executions against a shared candidate
 * pool. Exact call_id matches lock first in O(E + C); remaining executions are
 * paired with time-overlapping candidates via an O((E + C) log C) sweep-line
 * and solved globally per connected component with Maximum-Weight Bipartite
 * Matching, preventing overlapping/prefix-similar parallel commands from
 * stealing each other's candidates. Each candidate is consumed at most once.
 *
 * @param {Array<{id: string, command: string, timestamp: number}>} execEvents
 * @param {Array<{call_id: string, timestamp: number, args: unknown}>} candidates
 * @param {{windowMs?: number}} [options]
 * @returns {Map<string, {call_id: string, score: number, basis: string}>} exec id -> match
 */
export function matchBatch(execEvents, candidates, options = {}) {
  const results = new Map();
  if (!Array.isArray(execEvents) || !execEvents.length || !Array.isArray(candidates) || !candidates.length) {
    return results;
  }

  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const sortedExecs = [...execEvents].sort((a, b) => a.timestamp - b.timestamp);

  // Pass 1: Lock exact id matches first so fuzzy text matching never steals a
  // candidate whose own execution carries its exact call_id.
  const candById = new Map();
  for (let i = 0; i < candidates.length; i++) {
    const id = candidates[i].call_id;
    if (id !== undefined && !candById.has(id)) candById.set(id, i);
  }
  const claimedCand = new Uint8Array(candidates.length);
  const prepExecs = [];
  let maxMargin = 0;

  for (let i = 0; i < sortedExecs.length; i++) {
    const exec = sortedExecs[i];
    if (exec.id !== undefined) {
      const ci = candById.get(exec.id);
      if (ci !== undefined && !claimedCand[ci]) {
        claimedCand[ci] = 1;
        results.set(exec.id, { call_id: candidates[ci].call_id, score: 1, basis: 'id' });
        continue;
      }
    }
    if (!Number.isFinite(exec.timestamp)) continue;
    const command = stripCommandWrapper(exec.command);
    if (!command) continue;
    const margin = Number.isFinite(exec.margin) ? exec.margin : DEFAULT_MARGIN_MS;
    if (margin > maxMargin) maxMargin = margin;
    prepExecs.push({
      exec,
      command,
      isUtility: UTILITY_CHILD.test(command),
      margin,
      lazySam: { sam: null },
    });
  }
  if (!prepExecs.length) return results;

  // Pass 2: Build candidate envelopes for the O((E + C) log C) sweep-line.
  // Flattening candidate args is deferred until a candidate actually overlaps
  // an execution's time window.
  const prepCands = [];
  for (let i = 0; i < candidates.length; i++) {
    if (claimedCand[i]) continue;
    const c = candidates[i];
    const isCausal = Number.isFinite(c.window_start);
    if (!isCausal && !Number.isFinite(c.timestamp)) continue;
    const lo = isCausal ? c.window_start - maxMargin : c.timestamp - windowMs;
    const hi = isCausal
      ? (Number.isFinite(c.window_end) ? c.window_end : c.window_start + OPEN_WINDOW_CAP_MS) + maxMargin
      : c.timestamp + windowMs;
    prepCands.push({ c, origIdx: i, lo, hi, prepared: false, candidateText: '', proposed: '' });
  }
  if (!prepCands.length) return results;

  prepCands.sort((a, b) => a.lo - b.lo || a.origIdx - b.origIdx);
  for (let i = 0; i < prepCands.length; i++) prepCands[i].idx = i;

  const execAdj = Array.from({ length: prepExecs.length }, () => []);
  const candAdj = Array.from({ length: prepCands.length }, () => []);
  const active = new EndMinHeap();
  let ptr = 0;

  for (let ei = 0; ei < prepExecs.length; ei++) {
    const pe = prepExecs[ei];
    const ts = pe.exec.timestamp;
    while (ptr < prepCands.length && prepCands[ptr].lo <= ts) {
      active.push(prepCands[ptr++]);
    }
    while (active.size > 0 && active.peek().hi < ts) {
      active.pop();
    }
    const items = active.items;
    for (let k = 0; k < items.length; k++) {
      const pc = items[k];
      if (!inTimeWindow(pc.c, pe.exec, { windowMs, margin: pe.margin })) continue;
      if (!pc.prepared) {
        pc.candidateText = flattenText(pc.c.args);
        pc.proposed = pc.candidateText ? (proposedCommandText(pc.c.args) || pc.candidateText) : '';
        pc.prepared = true;
      }
      if (!pc.candidateText) continue;
      const score = scorePrepared(pe.command, pe.isUtility, pc.candidateText, pc.proposed, pe.lazySam);
      if (score < MATCH_THRESHOLD) continue;
      const edge = {
        ei,
        cj: pc.idx,
        score,
        closeness: lengthCloseness(pe.command.length, pc.proposed.length),
        dist: candidateDistance(pc.c, ts),
      };
      execAdj[ei].push(edge);
      candAdj[pc.idx].push(edge);
    }
  }

  // Pass 3: Split the bipartite graph into connected components and solve each
  // component globally via Maximum-Weight Bipartite Matching.
  const visitedExec = new Uint8Array(prepExecs.length);
  const visitedCand = new Uint8Array(prepCands.length);

  for (let start = 0; start < prepExecs.length; start++) {
    if (visitedExec[start] || execAdj[start].length === 0) continue;
    const compExecs = [];
    const compCands = [];
    const qExec = [start];
    visitedExec[start] = 1;

    let head = 0;
    while (head < qExec.length) {
      const ei = qExec[head++];
      compExecs.push(ei);
      for (const edge of execAdj[ei]) {
        const cj = edge.cj;
        if (visitedCand[cj]) continue;
        visitedCand[cj] = 1;
        compCands.push(cj);
        for (const rev of candAdj[cj]) {
          if (!visitedExec[rev.ei]) {
            visitedExec[rev.ei] = 1;
            qExec.push(rev.ei);
          }
        }
      }
    }

    compExecs.sort((a, b) => a - b);
    compCands.sort((a, b) => prepCands[a].origIdx - prepCands[b].origIdx);
    solveComponent(compExecs, compCands, execAdj, prepExecs, prepCands, results);
  }

  return results;
}
