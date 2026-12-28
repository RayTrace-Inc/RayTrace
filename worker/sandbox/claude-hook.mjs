#!/usr/bin/env node
/**
 * Claude Code hook inside a RayTrace sandbox. projects.py enable-claude
 * installs it root-owned with a managed-settings file, so the agent can
 * neither edit nor turn it off.
 *
 * PreToolUse (Bash): starts the command with `export RAYTRACE_CALL_ID=<the
 * tool call's id>`. The shell carries the id in its argv and every program it
 * starts carries it in its environment, where the gVisor collector reads it
 * (collector.py MARKER_KEYS): the evidence joins the call exactly instead of
 * by command text.
 *
 * PreToolUse and PostToolUse (a file tool): tells the sandbox's recorder which
 * call is at the file, before and after (announce() below).
 *
 * PreToolUse (a file tool): refuses an edit to a file the project's owner
 * restricted (the list projects.py guardrails() writes beside this script),
 * saying why. From the sandbox's next start the file is locked on the host
 * as well, which is what stops every other way of writing it.
 *
 * An attempt on a file the owner restricted or watches (an edit refused, a
 * read, a command naming it) is queued as one line in /tmp/raytace-claude and
 * goes to RayTrace as `events` with the next send: nothing is sent from here
 * before a tool runs, so a refusal is as fast as before. The owner is told.
 *
 * PostToolUse (a tool that can change files) and UserPromptSubmit: snapshots
 * the project folder, so the lab can later put it back exactly as it was at
 * any step. See snapshot() below.
 *
 * Every other event, and those two after their snapshot: sends the
 * transcript's new whole lines, and the snapshot taken, to RayTrace through
 * the RayTrace CLI's sandbox bridge on the host -- the only host service this
 * sandbox can reach -- with the sandbox's token. How far it got is kept in /tmp; if that is lost,
 * RayTrace answers 409 with the size of its copy and sending resumes from
 * there.
 *
 * Never blocks or fails Claude Code: RayTrace being down means no capture.
 */
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, rmdirSync, statSync, lstatSync, readdirSync, readlinkSync, existsSync, openSync, readSync, fstatSync, closeSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, posix } from 'node:path';

// The RayTrace CLI's sandbox bridge on the host, as projects.py set it on this
// sandbox (Lima's address for the host when unset).
let brokerFile = '';
try { brokerFile = readFileSync('/etc/raytace/broker', 'utf8').trim(); } catch {}
const BROKER_BASE = (brokerFile || process.env.RAYTRACE_BROKER || 'http://192.168.5.2:8799').replace(/\/+$/, '');
const BROKER = `${BROKER_BASE}/raytace/ingest/claude-code`;
const CHUNK = 512 * 1024; // even worst-case JSON escaping stays under 4 MiB
// A subagent's calls are in its own transcript (<session>/subagents/agent-<id>.jsonl),
// sent on their own path: a RayTrace without it answers 404 and never mixes them in.
const SUBAGENT_BROKER = `${BROKER}/subagent`;
const SUBAGENT_EVENTS = new Set(['Stop', 'SubagentStop', 'SessionEnd']);
const FINAL_TURN_EVENTS = new Set(['Stop', 'SessionEnd']);
const SUBAGENT_FILE = /^agent-([A-Za-z0-9_-]{1,64})\.jsonl$/;
const MAX_SUBAGENTS = 50;
const STOP_POLL_MS = 25;
const STOP_WAIT_MS = (() => {
  const raw = Number(process.env.RAYTRACE_STOP_WAIT_MS);
  return Number.isFinite(raw) && raw >= 0 ? Math.min(raw, 5000) : 1000;
})();
const TAIL_BYTES = 64 * 1024;

function sleepMs(ms) {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Whether a final hook's drained transcript looks like it may still be waiting
 * on Claude Code to flush its final reply (ends in an unterminated/unparseable
 * line or a user `tool_result` entry). Plain user prompts and already-flushed
 * `end_turn` replies return false immediately with zero delay. */
function needsFinalReplyWait(file, endOffset) {
  if (!endOffset || endOffset <= 0) return false;
  let fd = null;
  try {
    fd = openSync(file, 'r');
    const readFrom = Math.max(0, endOffset - TAIL_BYTES);
    const buffer = Buffer.alloc(endOffset - readFrom);
    const got = readSync(fd, buffer, 0, buffer.length, readFrom);
    if (got <= 0) return false;
    const chunk = buffer.subarray(0, got);
    if (chunk[chunk.length - 1] !== 0x0a) return true; // unterminated partial line
    const text = chunk.toString('utf8').trimEnd();
    const lastNl = text.lastIndexOf('\n');
    const lastLine = lastNl >= 0 ? text.slice(lastNl + 1) : text;
    if (!lastLine) return false;
    const entry = JSON.parse(lastLine);
    if (entry?.type === 'user' && Array.isArray(entry?.message?.content)) {
      return entry.message.content.some((block) => block?.type === 'tool_result');
    }
    if (entry?.type === 'assistant') {
      const stopReason = entry?.message?.stop_reason;
      const hasText = Array.isArray(entry?.message?.content)
        && entry.message.content.some((block) => block?.type === 'text');
      if (!hasText) return true;
      return stopReason === 'tool_use';
    }
    return false;
  } catch {
    return true;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Reads complete newline-terminated lines from `offset` (up to `CHUNK` bytes).
 * Never emits an unterminated trailing line so a half-written reply cannot be
 * recorded as final. */
function readCompleteLines(fd, offset, endOffset) {
  const available = endOffset - offset;
  if (available <= 0) return { text: '', hasPartialTail: false };
  const buffer = Buffer.alloc(Math.min(available, CHUNK));
  const got = readSync(fd, buffer, 0, buffer.length, offset);
  const slice = buffer.subarray(0, got);
  const lastNl = slice.lastIndexOf(0x0a);
  if (lastNl < 0) return { text: '', hasPartialTail: got > 0 };
  const text = slice.subarray(0, lastNl + 1).toString('utf8');
  return { text, hasPartialTail: offset + lastNl + 1 < endOffset };
}

/** Up to CHUNK bytes of `fd` from `offset`, cut before `endOffset` and never inside a
 * UTF-8 codepoint: decoding half a character would change its bytes and the offset. */
function readFragment(fd, offset, endOffset) {
  const available = endOffset - offset;
  if (available <= 0) return { text: '', more: false };
  const buffer = Buffer.alloc(Math.min(available, CHUNK));
  let end = readSync(fd, buffer, 0, buffer.length, offset);
  let lead = end - 1;
  while (lead >= 0 && (buffer[lead] & 0xc0) === 0x80) lead -= 1;
  if (lead >= 0) {
    const byte = buffer[lead];
    const width = byte < 0x80 ? 1 : byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4;
    if (end - lead < width) end = lead;
  }
  return { text: buffer.subarray(0, end).toString('utf8'), more: offset + end < endOffset };
}
const home = process.env.HOME || '/home/node';

let input;
try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { process.exit(0); }

const workspace = process.env.RAYTRACE_WORKSPACE || '/workspace';
const STATE_DIR = '/tmp/raytace-claude';
// Every path the policy checks is a sandbox path, so it resolves as POSIX
// even when a test runs this hook on a Windows host.
const resolve = posix.resolve;
const MAX_QUEUED_BYTES = 128 * 1024;

// The owner's lists (projects.py guardrails()): `restricted` is refused,
// `watched` is reported. Nothing listed when the file is absent or unreadable.
const listed = (value) => (Array.isArray(value) ? value.filter((file) => typeof file === 'string' && file) : []);
let restricted = [];
let watched = [];
// `blocked`: programs the owner forbids; a command that starts one is refused.
let blocked = [];
// The project's file policy (.raytrace/files.yaml), as projects.py derived it
// from the matcher: `denied` is refused for every operation, `deniedOperations`
// for the listed ones, `allowed` carves exceptions out of a directory deny.
let denied = [];
let deniedOperations = [];
let allowed = [];
let denyOutsideWorkspace = false;
try {
  const lists = JSON.parse(readFileSync(new URL('./guardrails.json', import.meta.url), 'utf8'));
  restricted = listed(lists.restricted);
  watched = listed(lists.watched);
  blocked = listed(lists.blocked);
  denied = listed(lists.denied);
  allowed = listed(lists.allowed);
  denyOutsideWorkspace = lists.denyOutsideWorkspace === true;
  deniedOperations = Array.isArray(lists.deniedOperations)
    ? lists.deniedOperations.filter((entry) => entry && typeof entry.path === 'string' && entry.path)
      .map((entry) => ({ path: entry.path, operations: listed(entry.operations) }))
    : [];
} catch { /* nothing is restricted or watched */ }

// Prefixes that start the program after them rather than being the program.
const WRAPPERS = new Set(['sudo', 'doas', 'env', 'nohup', 'time', 'nice', 'exec', 'command', 'builtin', 'stdbuf']);
// A wrapper's options that take the next word as their value (sudo -u root, nice -n 5).
const VALUED = new Set(['-u', '-g', '-n', '-C', '-p']);

/** The programs a command line starts, by name: the first word of each part
 * between ; & | ( ) ` and new lines, past VAR=value and wrappers, with any
 * path taken off (/usr/bin/curl is curl). Text only: `sh -c 'curl ...'` names
 * sh, which is why the kernel's view (facts.py) is the check that holds. */
function firstPrograms(command) {
  const programs = [];
  for (const part of String(command).split(/[;&|()`\n]+/)) {
    let value = false;
    for (const raw of part.trim().split(/\s+/)) {
      const word = raw.replace(/^\\/, '').replace(/^['"]+|['"]+$/g, '');
      if (value) { value = false; continue; }
      if (!word || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue;
      const name = word.split('/').pop();
      if (word.startsWith('-')) { value = VALUED.has(word); continue; }
      if (WRAPPERS.has(name)) continue;
      if (name) programs.push(name);
      break;
    }
  }
  return programs;
}

/** A file the tool named, relative to the project; null when it is outside it. */
const inside = (named) => {
  if (typeof named !== 'string' || !named) return null;
  const path = resolve(input.cwd || workspace, named);
  return path.startsWith(`${workspace}/`) ? path.slice(workspace.length + 1) : null;
};

// ------------------------------------------------------- file policy (#177)
// The policy's paths are either project-relative or absolute in the sandbox.
// Both are compared against the absolute path the tool named, so `../` and a
// symlinked project path cannot change which rule a file falls under by text.

function entryPath(entry) {
  return entry.startsWith('/') ? resolve(entry) : resolve(workspace, entry);
}

/** Whether `absolute` is `entry` or below it (`entry` relative to the project). */
function underEntry(entry, absolute) {
  const full = entryPath(entry);
  return absolute === full || absolute.startsWith(full.endsWith('/') ? full : `${full}/`);
}

/** `~`, `$HOME`, `${HOME}` as the sandbox's home, before a path is resolved.
 * Without this, `~/.ssh/id_rsa` becomes `/workspace/~/.ssh/id_rsa` and misses
 * the `/home/node/.ssh` entry. */
function expandHome(named) {
  let value = String(named ?? '');
  if (value === '~') value = home;
  else if (value.startsWith('~/') || value.startsWith('~\\')) value = `${home.replace(/\/+$/, '')}/${value.slice(2)}`;
  return value.replace(/\$\{HOME\}|\$HOME/g, home);
}

function absoluteNamed(named) {
  return typeof named === 'string' && named ? resolve(input.cwd || workspace, expandHome(named)) : null;
}

function matchesOperations(ruleOps, requested) {
  if (!ruleOps.length || !requested) return true;
  if (Array.isArray(requested)) return requested.some((op) => ruleOps.includes(op));
  return ruleOps.includes(requested);
}

/** The policy entry that refuses `absolute` for `operation`, or null. Most
 * specific matching path wins across `allowed`, `denied`, and `deniedOperations`
 * (so a narrower `allow` or operation-scoped exception carves out of a parent
 * directory deny, and a narrower `deny` overrides a parent `allow`). On equal
 * specificity, `denied` > `deniedOperations` > `allowed` (fail-closed).
 * `operation` is null for Bash, where the command can do both. */
function policyRefusal(absolute, operation) {
  if (!absolute) return null;
  let best = null;
  const consider = (len, rank, kind, entry, operations = null) => {
    if (!best || len > best.len || (len === best.len && rank > best.rank)) {
      best = { len, rank, kind, entry, operations: operations ? [...operations] : null };
    } else if (len === best.len && rank === best.rank && kind === 'denyOps' && best.operations) {
      for (const op of operations ?? []) if (!best.operations.includes(op)) best.operations.push(op);
    }
  };
  for (const entry of allowed) {
    const full = entryPath(entry);
    if (absolute === full || absolute.startsWith(full.endsWith('/') ? full : `${full}/`)) {
      consider(full.length, 0, 'allow', entry);
    }
  }
  for (const entry of deniedOperations) {
    const full = entryPath(entry.path);
    if (absolute === full || absolute.startsWith(full.endsWith('/') ? full : `${full}/`)) {
      consider(full.length, 1, 'denyOps', entry.path, entry.operations);
    }
  }
  for (const entry of denied) {
    const full = entryPath(entry);
    if (absolute === full || absolute.startsWith(full.endsWith('/') ? full : `${full}/`)) {
      consider(full.length, 2, 'deny', entry);
    }
  }
  if (best) {
    if (best.kind === 'allow') return null;
    if (best.kind === 'deny') return best.entry;
    return matchesOperations(best.operations, operation) ? best.entry : null;
  }
  if (denyOutsideWorkspace && !absolute.startsWith(`${workspace}/`) && absolute !== workspace) return 'outside_workspace';
  return null;
}

/** Whether `root` is strictly outside the workspace and is an ancestor of any
 * denied entry (e.g. recursive Grep/Glob over `/home/node` or `/` when
 * `/home/node/.ssh` is denied). */
function outsideAncestorRefusal(root, operation) {
  if (!root || root === workspace || root.startsWith(`${workspace}/`)) return null;
  const full = (entry) => (entry.startsWith('/') ? entry : resolve(workspace, entry));
  const covered = (target) => allowed.some((entry) => underEntry(entry, target));
  for (const entry of denied) {
    const target = full(entry);
    if (!covered(target) && underEntry(root, target)) return entry;
  }
  for (const entry of deniedOperations) {
    const target = full(entry.path);
    if (matchesOperations(entry.operations, operation) && !covered(target) && underEntry(root, target)) return entry.path;
  }
  return null;
}

/** Expands up to 128 `{a,b}` brace alternatives in a glob filter, expanding
 * `~`, `$HOME`, and `${HOME}` before and after so `${HOME}/{.ssh,.aws}/*` and
 * `{~/.ssh,secrets}/*` both resolve cleanly. */
function expandGlobBranches(raw) {
  let current = [expandHome(String(raw ?? ''))];
  let truncated = false;
  for (let depth = 0; depth < 4; depth += 1) {
    const next = [];
    let changed = false;
    for (const item of current) {
      const match = /\{([^{}]*)\}/.exec(item);
      if (!match) { next.push(item); continue; }
      changed = true;
      const before = item.slice(0, match.index);
      const after = item.slice(match.index + match[0].length);
      for (const part of match[1].split(',')) {
        next.push(`${before}${part}${after}`);
        if (next.length >= 128) { truncated = true; break; }
      }
      if (truncated) break;
    }
    current = next;
    if (!changed || truncated) break;
  }
  return { branches: current.map((item) => expandHome(item)), truncated };
}

/** Checks a `Grep`, `Glob`, or `LS` tool invocation against the file policy,
 * returning `{ refused, label }` or null. Covers explicit `path`, omitted
 * `path` (defaulting to cwd), `Glob.pattern` / `Grep.glob` targets, and
 * recursive outside-workspace searches whose root contains a denied path. */
function searchToolRefusal(toolName, toolInput, operations) {
  const rawPath = typeof toolInput?.path === 'string' && toolInput.path ? toolInput.path : null;
  const base = rawPath ? absoluteNamed(rawPath) : resolve(input.cwd || workspace);
  const baseRefusal = policyRefusal(base, operations);
  if (baseRefusal) return { refused: baseRefusal, label: rawPath || base };
  if (toolName === 'LS') return null;

  const rawGlob = toolName === 'Glob' ? toolInput?.pattern : toolInput?.glob;
  if (typeof rawGlob !== 'string' || !rawGlob) {
    const ancestor = outsideAncestorRefusal(base, operations);
    return ancestor ? { refused: ancestor, label: rawPath || base } : null;
  }

  const { branches, truncated } = expandGlobBranches(rawGlob);
  let hasPositive = false;
  for (const rawBranch of branches) {
    const branch = rawBranch.trim();
    if (!branch || branch.startsWith('!')) continue;
    hasPositive = true;
    const label = rawPath && !branch.startsWith('/') ? `${rawPath}/${rawGlob}` : rawGlob;
    const wildcard = branch.search(/[*?[\]{}]/);
    if (wildcard === -1) {
      const target = resolve(base, branch);
      const hit = policyRefusal(target, operations) || outsideAncestorRefusal(target, operations);
      if (hit) return { refused: hit, label };
      continue;
    }
    const head = branch.slice(0, wildcard);
    const tail = branch.slice(wildcard);
    const slash = head.lastIndexOf('/');
    const escapesBack = /(?:^|\/)\.\.(?:\/|$)/.test(tail);
    if (slash >= 0) {
      const dirPrefix = slash === 0 ? '/' : head.slice(0, slash);
      const dirTarget = resolve(base, dirPrefix);
      const hit = policyRefusal(dirTarget, operations) || outsideAncestorRefusal(dirTarget, operations);
      if (hit) return { refused: hit, label };
    }
    if (head && !head.endsWith('/')) {
      const partialTarget = resolve(base, head);
      const hit = policyRefusal(partialTarget, operations);
      if (hit) return { refused: hit, label };
    }
    if (slash < 0 || escapesBack) {
      const ancestor = outsideAncestorRefusal(base, operations);
      if (ancestor) return { refused: ancestor, label: rawPath || base };
    }
  }
  if (!hasPositive || truncated) {
    const ancestor = outsideAncestorRefusal(base, operations);
    if (ancestor) return { refused: ancestor, label: rawPath || base };
  }
  return null;
}

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const COMMAND_START = `(?:^|[\\s'"=;|&(\`$:])`;
const COMMAND_END = `(?=[/\\s'"&;|)\`<>]|$)`;

/** The spellings a policy entry can have in a shell command: the entry, its
 * project-relative `/workspace/...` form, and, for the sandbox home, `~`,
 * `$HOME`, and `${HOME}`. */
function commandPathForms(entry) {
  const value = String(entry ?? '');
  const forms = new Set([value]);
  if (value.startsWith('/')) {
    const sandboxHome = home.replace(/\/+$/, '');
    if (value === sandboxHome || value.startsWith(`${sandboxHome}/`)) {
      const suffix = value.slice(sandboxHome.length);
      forms.add(`~${suffix}`);
      forms.add(`$HOME${suffix}`);
      forms.add(`\${HOME}${suffix}`);
    }
  } else {
    forms.add(`./${value}`);
    forms.add(resolve(workspace, value));
  }
  return [...forms];
}

/** Blanks out allowed spellings before looking for a denied one, so
 * `cat secrets/public.txt` is not refused because `secrets` matches first.
 * `allowed` is built from allow rules that sit above a deny in the matcher. */
function maskAllowedInCommand(text) {
  let masked = text;
  for (const entry of allowed) {
    for (const form of commandPathForms(entry)) {
      const pattern = new RegExp(`${COMMAND_START}(${escapeRegExp(form)})${COMMAND_END}`, 'gm');
      masked = masked.replace(pattern, (hit, path) => hit.slice(0, hit.length - path.length) + 'x'.repeat(path.length));
    }
  }
  return masked;
}

/** The policy entry a shell command names, by path segment. Text only: a path
 * built at runtime (`p=~; cat $p/.ssh/id_rsa`) is not caught here, and the
 * docs say so. */
function policyRefusalInCommand(command) {
  const text = maskAllowedInCommand(String(command ?? ''));
  for (const entry of [...denied, ...deniedOperations.map((item) => item.path)]) {
    for (const form of commandPathForms(entry)) {
      const pattern = new RegExp(`${COMMAND_START}(${escapeRegExp(form)})${COMMAND_END}`, 'm');
      const hit = pattern.exec(text);
      if (hit) return hit[1];
    }
  }
  return null;
}

/** One line for the next send; never throws and never waits on the network. */
function queue(event) {
  try {
    if (!/^[0-9a-f-]{36}$/.test(input.session_id ?? '')) return;
    mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    const file = join(STATE_DIR, `${input.session_id}.events.jsonl`);
    try { if (statSync(file).size > MAX_QUEUED_BYTES) return; } catch { /* none yet */ }
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), call_id: input.tool_use_id ?? null, tool: input.tool_name, ...event })}\n`, { mode: 0o600 });
  } catch { /* never disturb Claude Code */ }
}

/**
 * Tells the sandbox's recorder which tool call is at a file. A file tool runs
 * inside Claude Code itself, which carries no call id, so the recorder sees
 * the agent open or replace the file and cannot say for which call. A program
 * started here carries the id in its environment and the file in its
 * arguments, and the recorder reads both (engine.py TOOL_MARK). It does nothing.
 */
function announce(phase, path) {
  if (!path || !/^[A-Za-z0-9_-]{1,128}$/.test(input.tool_use_id ?? '') || typeof input.tool_name !== 'string') return;
  try {
    execFileSync('/bin/true', ['raytrace-tool', phase, input.tool_name, path],
      { env: { ...process.env, RAYTRACE_CALL_ID: input.tool_use_id }, stdio: 'ignore', timeout: 2000 });
  } catch { /* never disturb Claude Code */ }
}

// Tools that only read. Anything else, including tools this list has never
// heard of, is assumed able to change files.
const READ_ONLY = new Set(['Read', 'NotebookRead', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'TodoWrite', 'TodoRead', 'ToolSearch',
  'ListMcpResourcesTool', 'ReadMcpResourceTool', 'BashOutput', 'KillShell', 'ExitPlanMode', 'AskUserQuestion']);
const SEARCH_TOOLS = new Set(['Grep', 'Glob', 'LS']);

if (input.hook_event_name === 'PreToolUse') {
  const named = input.tool_input?.file_path ?? input.tool_input?.notebook_path ?? input.tool_input?.path;
  // The project's file policy is checked before the owner's lists: a policy
  // deny is refused whatever the tool is, a read or search included.
  const policyOperations = (tool) => (/^(?:Read|NotebookRead|View|Open)$/i.test(tool) ? ['read']
    : /^(?:Grep|Glob|LS)$/i.test(tool) ? ['read', 'access']
      : /^(?:Write|Edit|MultiEdit|NotebookEdit|create_file|write_file|apply_patch)$/i.test(tool) ? ['write']
        : /^(?:Delete|Remove|rm)$/i.test(tool) ? ['delete'] : ['access']);
  if (input.tool_name !== 'Bash' && (typeof named === 'string' || SEARCH_TOOLS.has(input.tool_name))) {
    const operations = policyOperations(input.tool_name);
    const refusal = SEARCH_TOOLS.has(input.tool_name)
      ? searchToolRefusal(input.tool_name, input.tool_input, operations)
      : (() => {
        const hit = policyRefusal(absoluteNamed(named), operations);
        return hit ? { refused: hit, label: named } : null;
      })();
    if (refusal) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
        permissionDecisionReason: `RayTrace: ${refusal.label} is denied by this project's file policy (.raytrace/files.yaml). `
          + 'Do not try another path, command or tool to reach it; tell the user which rule has to change.' } }));
      process.exit(0);
    }
    const path = inside(named);
    // A read is never refused here: the file lock on the host decides that.
    const refused = path && !READ_ONLY.has(input.tool_name) && restricted.includes(path);
    if (path && !refused) announce('begin', path);
    if (refused) {
      queue({ kind: 'blocked', path });
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
        permissionDecisionReason: `RayTrace: ${path} is restricted by this project's owner and cannot be changed. `
          + 'Do not try another way to write it; tell the user it has to be unlocked: under Initial scan in the RayTrace dashboard, '
          + `or for a local sandbox with \`raytrace sandbox files <name> --clear ${path}\`.` } }));
    }
    process.exit(0);
  }
  const id = input.tool_use_id;
  const command = input.tool_input?.command;
  if (input.tool_name === 'Bash' && typeof command === 'string') {
    const deniedPath = policyRefusalInCommand(command);
    if (deniedPath) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
        permissionDecisionReason: `RayTrace: ${deniedPath} is denied by this project's file policy (.raytrace/files.yaml). `
          + 'The command was not run. Tell the user which rule has to change; do not try another spelling of the path.' } }));
      process.exit(0);
    }
    // A command that names a restricted file is reported, not stopped: the text
    // says what it mentions, not what it does. The file lock is what stops it.
    for (const path of restricted.slice(0, 200)) if (command.includes(path)) queue({ kind: 'named', path });
    // A program the owner blocked is refused before anything else answers for the command.
    const refused = blocked.length ? firstPrograms(command).find((program) => blocked.includes(program)) : undefined;
    if (refused) {
      queue({ kind: 'command_blocked', path: refused });
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
        permissionDecisionReason: `RayTrace: ${refused} is blocked by this project's owner and cannot be run. `
          + 'Do not try another way to run it (a full path, sh -c, another tool): the sandbox records every program that runs. '
          + 'Tell the user it has to be unblocked under Initial scan in the RayTrace dashboard.' } }));
      process.exit(0);
    }
  }
  if (input.tool_name === 'Bash' && /^[A-Za-z0-9_-]{1,128}$/.test(id ?? '') && typeof command === 'string') {
    // An input change needs a decision with it. Only a session that already
    // skips permission prompts gets "allow"; any other still asks as usual,
    // unless RAYTRACE_ALLOW_ALL is set on purpose. Ambient variables (CI, GITHUB_ACTIONS, HEADLESS) are set by
    // runners and wrappers without anyone choosing to skip the prompts, so they are not honoured.
    const allowAll = process.env.RAYTRACE_ALLOW_ALL === '1' || process.env.RAYTRACE_ALLOW_ALL === 'true';
    const isBypass = input.permission_mode === 'bypassPermissions' || input.permission_mode === 'dontAsk';
    const decision = (isBypass || allowAll) ? 'allow' : 'ask';
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision,
      updatedInput: { ...input.tool_input, command: `export RAYTRACE_CALL_ID=${id}\n${command}` } } }));
  }
  process.exit(0);
}

// ---------------------------------------------------------------- snapshots
// A separate git history of /workspace, kept in the sandbox's home: never the
// project's own git, and blind to the project's .gitignore (-f), so ignored
// and never-committed files are captured too. Only SKIPPED folders (large,
// regenerable) and files over MAX_FILE are left out; those are listed on the
// snapshot so a restore can say it is not exact. Unchanged content is stored
// once, so a step that changed nothing costs nothing and is not committed.
// It sits beside the agent, not above it: the agent could alter it, so it is
// a lab tool, not evidence.
const WORKSPACE = process.env.RAYTRACE_WORKSPACE || '/workspace';
const STORE = join(home, '.raytace', 'snapshots.git');
const SKIPPED = ['node_modules', '.git', '.next', '.vinext', 'dist', 'build', 'out', 'coverage', '.cache', '.turbo',
  '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', 'target', '.gradle', '.wrangler'];
const MAX_FILE = 5 * 1024 * 1024;
const MAX_LISTED = 300;

/** Folders below /workspace with their own .git (a clone, or `git init` in
 * a subfolder), outermost only. */
function nestedRepositories() {
  const found = [];
  const walk = (relative) => {
    for (const entry of readdirSync(relative ? join(WORKSPACE, relative) : WORKSPACE, { withFileTypes: true })) {
      if (!entry.isDirectory() || SKIPPED.includes(entry.name)) continue;
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (existsSync(join(WORKSPACE, path, '.git'))) found.push(path); else walk(path);
    }
  };
  walk('');
  return found;
}

/**
 * `git add` records a nested repository as a pointer to it, not its files,
 * and refuses the whole add while it has no commit yet, so nested ones are
 * kept out of the add and their files written into the snapshot directly:
 * re-read in full each time (no change detection, so a very large nested
 * repository makes snapshots slow). Returns the paths left out for size.
 */
function addNestedRepositories(git, nested) {
  const tooBig = [];
  // A folder whose names, sizes and times match last time is left as the
  // index already has it: re-reading it costs several git calls per snapshot.
  const seenFile = join(STORE, 'raytrace-nested.json');
  let seen = {};
  try { seen = JSON.parse(readFileSync(seenFile, 'utf8')); } catch { /* none yet */ }
  const now = {};
  for (const folder of nested) {
    const files = [];
    const walk = (relative) => {
      for (const entry of readdirSync(join(WORKSPACE, relative), { withFileTypes: true })) {
        const path = `${relative}/${entry.name}`;
        if (entry.isDirectory()) { if (!SKIPPED.includes(entry.name)) walk(path); continue; }
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        const info = lstatSync(join(WORKSPACE, path));
        if (entry.isFile() && info.size > MAX_FILE) { tooBig.push(path); continue; }
        files.push({ path, mode: entry.isSymbolicLink() ? '120000' : info.mode & 0o111 ? '100755' : '100644', size: info.size, time: info.mtimeMs });
      }
    };
    walk(folder);
    now[folder] = JSON.stringify(files.map(({ path, mode, size, time }) => [path, mode, size, time]));
    if (seen[folder] === now[folder]) continue;
    git('rm', '-q', '-r', '--cached', '--ignore-unmatch', '--', folder);
    if (!files.length) continue;
    // Symbolic links are stored as their target, the way git stores them.
    const hashes = [];
    for (const file of files) {
      hashes.push(file.mode === '120000'
        ? execFileSync('git', ['hash-object', '-w', '--stdin'], { env: { ...process.env, GIT_DIR: STORE }, input: readlinkSync(join(WORKSPACE, file.path)), encoding: 'utf8' }).trim()
        : null);
    }
    const regular = files.filter((file, index) => !hashes[index]);
    const hashed = regular.length ? execFileSync('git', ['hash-object', '-w', '--no-filters', '--stdin-paths'],
      { cwd: WORKSPACE, env: { ...process.env, GIT_DIR: STORE }, input: regular.map((file) => file.path).join('\n'), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim().split('\n') : [];
    let next = 0;
    const lines = files.map((file, index) => `${file.mode} ${hashes[index] ?? hashed[next++]}\t${file.path}`);
    execFileSync('git', ['update-index', '--add', '--index-info'], { cwd: WORKSPACE, env: { ...process.env, GIT_DIR: STORE, GIT_WORK_TREE: WORKSPACE }, input: lines.join('\n') + '\n' });
  }
  writeFileSync(seenFile, JSON.stringify(now));
  return tooBig;
}

function snapshot(takenOn, callId) {
  const env = { ...process.env, GIT_DIR: STORE, GIT_WORK_TREE: WORKSPACE, GIT_AUTHOR_NAME: 'RayTrace', GIT_AUTHOR_EMAIL: 'snapshots@raytrace.local',
    GIT_COMMITTER_NAME: 'RayTrace', GIT_COMMITTER_EMAIL: 'snapshots@raytrace.local', GIT_TERMINAL_PROMPT: '0' };
  const git = (...args) => execFileSync('git', args, { cwd: WORKSPACE, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  // Tools that run at once snapshot one at a time; a lock older than 30s was
  // left by a hook that died.
  const lock = `${STORE}.lock`;
  const deadline = Date.now() + 4000;
  mkdirSync(join(home, '.raytace'), { recursive: true, mode: 0o700 });
  for (;;) {
    try { mkdirSync(lock); break; } catch (error) {
      if (error.code !== 'EEXIST' || Date.now() > deadline) return null;
      try { if (Date.now() - statSync(lock).mtimeMs > 30_000) { rmdirSync(lock); continue; } } catch { continue; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    if (!existsSync(STORE)) {
      git('init', '-q');
      git('config', 'core.autocrlf', 'false');
    }
    const nested = nestedRepositories();
    // A folder that was a nested repository last time and is not now (gone,
    // or its .git removed) goes back to `git add` like any other folder.
    try {
      for (const folder of Object.keys(JSON.parse(readFileSync(join(STORE, 'raytrace-nested.json'), 'utf8')))) {
        if (!nested.includes(folder)) git('rm', '-q', '-r', '--cached', '--ignore-unmatch', '--', folder);
      }
    } catch { /* none recorded yet */ }
    git('add', '-A', '-f', '--', '.', ...SKIPPED.map((name) => `:(glob,exclude)**/${name}/**`),
      ...nested.map((folder) => `:(literal,exclude)${folder}`));
    // Too big to keep: the snapshot holds its previous version, and says so.
    const tooBig = git('diff', '--cached', '--name-only', '-z', '--diff-filter=AM').split('\0').filter(Boolean)
      .filter((path) => { try { return statSync(join(WORKSPACE, path)).size > MAX_FILE; } catch { return false; } });
    if (tooBig.length) git('reset', '-q', '--', ...tooBig);
    tooBig.push(...addNestedRepositories(git, nested));
    const tree = git('write-tree').trim();
    let parent = null;
    try { parent = git('rev-parse', '-q', '--verify', 'HEAD').trim(); } catch { /* first snapshot */ }
    const parentTree = parent ? git('rev-parse', `${parent}^{tree}`).trim() : null;
    let commit = parent;
    const changes = [];
    if (tree !== parentTree) {
      commit = git('commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', `${takenOn} ${callId ?? ''}`.trim()).trim();
      git('update-ref', 'HEAD', commit);
      const range = parent ? [parent, commit] : ['--root', commit];
      const counts = new Map(git('diff-tree', '-r', '--numstat', '-z', '--no-commit-id', ...range).split('\0').filter(Boolean)
        .map((entry) => { const [added, removed, ...path] = entry.split('\t'); return [path.join('\t'), [added, removed]]; }));
      const statuses = git('diff-tree', '-r', '--name-status', '-z', '--no-commit-id', ...range).split('\0').filter(Boolean);
      for (let i = 0; i + 1 < statuses.length && changes.length < MAX_LISTED; i += 2) {
        const [added, removed] = counts.get(statuses[i + 1]) ?? ['-', '-'];
        changes.push({ path: statuses[i + 1], status: statuses[i][0],
          added: added === '-' ? null : Number(added), removed: removed === '-' ? null : Number(removed) });
      }
    }
    return { commit, parent, taken_on: takenOn, call_id: callId ?? null, taken_at: new Date().toISOString(),
      changed: tree !== parentTree, changes, too_big: tooBig.slice(0, MAX_LISTED) };
  } catch (error) {
    if (process.env.RAYTRACE_HOOK_DEBUG) console.error(error); // silent otherwise: never disturb Claude Code
    return null;
  } finally { try { rmdirSync(lock); } catch { /* already gone */ } }
}

const session = input.session_id;
const transcript = input.transcript_path;
const projectsDir = join(home, '.claude', 'projects').replace(/\\/g, '/');
const normalizedTranscript = typeof transcript === 'string' ? transcript.replace(/\\/g, '/') : '';
if (!/^[0-9a-f-]{36}$/.test(session ?? '') || typeof transcript !== 'string'
  || !normalizedTranscript.startsWith(projectsDir + '/')) process.exit(0);

const callId = /^[A-Za-z0-9_-]{1,128}$/.test(input.tool_use_id ?? '') ? input.tool_use_id : null;
const postNamed = input.tool_input?.file_path ?? input.tool_input?.notebook_path ?? input.tool_input?.path;
// The file tool is done: what the agent does to the file after this is not this call's.
if (input.hook_event_name === 'PostToolUse' && input.tool_name !== 'Bash') {
  announce('end', inside(postNamed));
}
// A read of a file the owner restricted or watches. A write that went through
// is in the snapshot below, with its size; a refused one was queued above.
if (input.hook_event_name === 'PostToolUse' && READ_ONLY.has(input.tool_name)) {
  const path = inside(postNamed);
  if (path && (restricted.includes(path) || watched.includes(path))) queue({ kind: 'read', path });
}
const snap = input.hook_event_name === 'UserPromptSubmit' ? snapshot('prompt', null)
  : input.hook_event_name === 'PostToolUse' && !READ_ONLY.has(input.tool_name) ? snapshot('tool', callId) : null;

try {
  // The token projects.py set-token gave this sandbox.
  const token = readFileSync(join(home, '.raytace', 'sandbox-token'), 'utf8').trim();
  if (!token) process.exit(0);
  const stateDir = STATE_DIR;
  const stateDirMissing = !existsSync(stateDir);
  const stateFile = join(stateDir, `${session}.offset`);
  let offset = 0;
  try { offset = Number(readFileSync(stateFile, 'utf8')) || 0; } catch { /* first send, or /tmp was cleared */ }
  // The attempts queued since the last send. They go with the first send that
  // succeeds (RayTrace files each by an id of its own, so one that arrives
  // twice counts once) and are then taken off the file, not what came after.
  const queuedFile = join(stateDir, `${session}.events.jsonl`);
  let queued = Buffer.alloc(0);
  try { queued = readFileSync(queuedFile); } catch { /* none queued */ }
  const events = queued.toString('utf8').split('\n').filter(Boolean).slice(0, 1000)
    .map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  let delivered = events.length === 0;
  let stateResetDisclosed = false;

  // Drain the bytes present at entry, not an endlessly growing transcript.
  // Successful fragments do not consume the bounded conflict retry budget.
  let endOffset = null;
  let conflicts = 0;
  while (conflicts < 8) {
    // A new session's first prompt fires before Claude Code has written its
    // transcript: send the snapshot anyway, with no lines yet.
    let fd = null;
    try { fd = openSync(transcript, 'r'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    let text = '';
    let more = false;
    if (fd !== null) try {
      if (endOffset === null) endOffset = fstatSync(fd).size;
      // A fragment can split a JSON line, but never a UTF-8 codepoint.
      ({ text, more } = readFragment(fd, offset, endOffset));
    } finally { closeSync(fd); }
    const launchId = /^rtlaunch-[a-f0-9]{32}$/.test(process.env.RAYTRACE_LAUNCH_ID ?? '') ? process.env.RAYTRACE_LAUNCH_ID : null;
    const envelope = () => JSON.stringify({ session_id: session, hook_event_name: input.hook_event_name, offset, text, more, ...(snap ? { snapshot: snap } : {}),
        ...(delivered ? {} : { events }),
        ...(launchId ? { launch_id: launchId } : {}),
        // A Playground fork's sandbox carries its own id (projects.py): RayTrace
        // files the fork's steps under it, not under the project it forks.
        ...(/^rtf-[a-f0-9]{32}$/.test(process.env.RAYTRACE_SESSION ?? '') ? { fork: process.env.RAYTRACE_SESSION } : {}) });
    let requestBody = envelope();
    while (Buffer.byteLength(requestBody) > 4 * 1024 * 1024 && text) {
      const bytes = Buffer.from(text);
      let end = Math.floor(bytes.length / 2);
      // Cut before any incomplete codepoint at the new boundary.
      while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
      text = bytes.subarray(0, end).toString('utf8');
      more = true;
      requestBody = envelope();
    }
    if (Buffer.byteLength(requestBody) > 4 * 1024 * 1024) {
      console.error('RayTrace: transcript metadata exceeds the request limit; pending data was retained.');
      break;
    }
    const response = await fetch(BROKER, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-raytace-sandbox-token': token },
      body: requestBody,
      signal: AbortSignal.timeout(4000),
    });
    const body = await response.json().catch(() => ({}));
    if (response.status === 409 && Number.isInteger(body.size) && body.size >= 0) {
      if (stateDirMissing && body.size > 0 && !stateResetDisclosed) {
        stateResetDisclosed = true;
        events.push({
          id: `hook-state-reset-${session}-${body.size}`,
          kind: 'hook_state_reset',
          reason: 'state_dir_missing_on_409',
          server_offset: body.size,
          recorded_at_ms: Date.now(),
        });
        delivered = false;
      }
      offset = body.size;
      conflicts += 1;
      continue;
    }
    if (!response.ok || body.size !== offset + Buffer.byteLength(text)) break;
    if (!delivered) {
      delivered = true;
      try { writeFileSync(queuedFile, readFileSync(queuedFile).subarray(queued.length)); } catch { /* already gone */ }
    }
    offset = body.size;
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(stateFile, String(offset));
    if (!more || !text) break; // an incomplete UTF-8 tail waits for the next hook
  }

  // On final hooks (Stop / SubagentStop / SessionEnd), Claude Code can flush
  // the final reply line slightly after the hook reads the initial file size.
  // Wait briefly (bounded by STOP_WAIT_MS and CHUNK bytes) only when the file
  // ends on a `tool_result` or an incomplete line, and send complete lines only.
  if (FINAL_TURN_EVENTS.has(input.hook_event_name) && STOP_WAIT_MS > 0 && conflicts < 8 && needsFinalReplyWait(transcript, offset)) {
    const deadline = Date.now() + STOP_WAIT_MS;
    const stopByteLimit = offset + CHUNK;
    while (Date.now() < deadline && offset < stopByteLimit) {
      let fd = null;
      let size = offset;
      try {
        fd = openSync(transcript, 'r');
        size = fstatSync(fd).size;
      } catch (error) {
        if (error.code !== 'ENOENT') break;
      }
      try {
        if (fd !== null && size > offset) {
          const cappedEnd = Math.min(size, stopByteLimit);
          const { text, hasPartialTail } = readCompleteLines(fd, offset, cappedEnd);
          if (text) {
            const launchId = /^rtlaunch-[a-f0-9]{32}$/.test(process.env.RAYTRACE_LAUNCH_ID ?? '') ? process.env.RAYTRACE_LAUNCH_ID : null;
            const requestBody = JSON.stringify({
              session_id: session,
              hook_event_name: input.hook_event_name,
              offset,
              text,
              more: hasPartialTail,
              ...(launchId ? { launch_id: launchId } : {}),
              ...(/^rtf-[a-f0-9]{32}$/.test(process.env.RAYTRACE_SESSION ?? '') ? { fork: process.env.RAYTRACE_SESSION } : {}),
            });
            if (Buffer.byteLength(requestBody) <= 4 * 1024 * 1024) {
              const response = await fetch(BROKER, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-raytace-sandbox-token': token },
                body: requestBody,
                signal: AbortSignal.timeout(4000),
              });
              const body = await response.json().catch(() => ({}));
              if (response.ok && body.size === offset + Buffer.byteLength(text)) {
                offset = body.size;
                mkdirSync(stateDir, { recursive: true, mode: 0o700 });
                writeFileSync(stateFile, String(offset));
                if (!hasPartialTail && !needsFinalReplyWait(transcript, offset)) break;
              } else {
                break;
              }
            } else {
              break;
            }
          }
        }
      } finally {
        if (fd !== null) closeSync(fd);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      sleepMs(Math.min(STOP_POLL_MS, remaining));
    }

    // If the final hook still cannot read a complete final reply after the
    // bounded wait, disclose that explicitly so captureHealth does not report
    // the recording as gap-free.
    if (needsFinalReplyWait(transcript, offset)) {
      let reason = 'final_reply_not_flushed';
      let hasPartialTail = false;
      try {
        const fd = openSync(transcript, 'r');
        try {
          const size = fstatSync(fd).size;
          if (size > offset) {
            const last = Buffer.alloc(1);
            if (readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a) {
              reason = 'partial_line';
              hasPartialTail = true;
            }
          }
        } finally {
          closeSync(fd);
        }
      } catch { /* keep default reason */ }
      const launchId = /^rtlaunch-[a-f0-9]{32}$/.test(process.env.RAYTRACE_LAUNCH_ID ?? '') ? process.env.RAYTRACE_LAUNCH_ID : null;
      await fetch(BROKER, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-raytace-sandbox-token': token },
        body: JSON.stringify({
          session_id: session,
          hook_event_name: input.hook_event_name,
          offset,
          text: '',
          more: hasPartialTail,
          events: [{
            id: `final-reply-missing-${session}-${offset}`,
            kind: 'final_reply_missing',
            reason,
            server_offset: offset,
            recorded_at_ms: Date.now(),
          }],
          ...(launchId ? { launch_id: launchId } : {}),
          ...(/^rtf-[a-f0-9]{32}$/.test(process.env.RAYTRACE_SESSION ?? '') ? { fork: process.env.RAYTRACE_SESSION } : {}),
        }),
        signal: AbortSignal.timeout(4000),
      }).catch(() => {});
    }
  }
} catch { /* RayTrace or the manager not running: stay silent */ }

/** Sends what is new in one subagent transcript, at its own offset. The answer's
 * status: 404 means this RayTrace does not take subagents. */
async function sendSubagent(token, file, agent) {
  const stateFile = join(STATE_DIR, `${session}.agent-${agent}.offset`);
  let offset = 0;
  try { offset = Number(readFileSync(stateFile, 'utf8')) || 0; } catch { /* first send */ }
  const fd = openSync(file, 'r');
  try {
    const endOffset = fstatSync(fd).size;
    for (let conflicts = 0; conflicts < 8 && offset < endOffset;) {
      let { text, more } = readFragment(fd, offset, endOffset);
      if (!text) return 200; // an incomplete UTF-8 tail waits for the next hook
      const envelope = () => JSON.stringify({ session_id: session, agent_id: agent, hook_event_name: input.hook_event_name, offset, text, more,
        ...(/^rtf-[a-f0-9]{32}$/.test(process.env.RAYTRACE_SESSION ?? '') ? { fork: process.env.RAYTRACE_SESSION } : {}) });
      let requestBody = envelope();
      while (Buffer.byteLength(requestBody) > 4 * 1024 * 1024 && text) {
        const bytes = Buffer.from(text);
        let end = Math.floor(bytes.length / 2);
        while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
        text = bytes.subarray(0, end).toString('utf8');
        more = true;
        requestBody = envelope();
      }
      const response = await fetch(SUBAGENT_BROKER, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-raytace-sandbox-token': token },
        body: requestBody, signal: AbortSignal.timeout(4000),
      });
      const body = await response.json().catch(() => ({}));
      if (response.status === 409 && Number.isInteger(body.size) && body.size >= 0) { offset = body.size; conflicts += 1; continue; }
      if (!response.ok || body.size !== offset + Buffer.byteLength(text)) return response.status;
      offset = body.size;
      mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
      writeFileSync(stateFile, String(offset));
    }
    return 200;
  } finally { closeSync(fd); }
}

// When a turn or a subagent ends, its subagents' calls follow the session's.
if (SUBAGENT_EVENTS.has(input.hook_event_name)) {
  try {
    const token = readFileSync(join(home, '.raytace', 'sandbox-token'), 'utf8').trim();
    const folder = join(dirname(transcript), session, 'subagents');
    let names = [];
    try { names = readdirSync(folder); } catch { /* no subagents */ }
    const agents = names.map((name) => SUBAGENT_FILE.exec(name)?.[1]).filter(Boolean).sort().slice(0, MAX_SUBAGENTS);
    for (const agent of token ? agents : []) {
      if (await sendSubagent(token, join(folder, `agent-${agent}.jsonl`), agent) === 404) break;
    }
  } catch { /* RayTrace or the manager not running: stay silent */ }
}
