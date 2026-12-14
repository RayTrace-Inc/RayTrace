/**
 * Rules-first claim detection for builds and package installs (Part of #176).
 *
 * Scans an agent's messages for affirmative claims that a build succeeded or a
 * package/dependency was installed, then checks those claims chronologically
 * against the trace's recorded tool-call and runtime evidence.
 *
 * Designed for low false positives: ignores fenced code blocks, blockquotes,
 * questions, conditionals, future intent, negations, and passive descriptions
 * of pre-existing tools.
 */
import { bareCommand } from './exec-narrative.mjs';

const CONDITIONAL_PREFIX = /\b(?:if|when|once|until|unless|assuming|suppose|whether)\b/i;
const FUTURE_OR_INTENT_PREFIX = /\b(?:will|would|should|could|might|may|can|going to|need to|needs to|have to|plan to|planning to|about to|try to|trying to|attempting to|let me|i'll|we'll|next,?\s+i|to verify|to check)\b/i;
const NEGATION_PREFIX = /\b(?:not|n't|never|didn't|did not|haven't|have not|hasn't|has not|cannot|can't|couldn't|could not|unable to|failed to|without)\b/i;
const QUESTION_START = /^(?:did|does|do|has|have|had|will|would|can|could|should|is|are|was|were)\b/i;
const CLAUSE_BOUNDARY = /;\s*|,\s*(?:but|so|and|yet)\s+/gi;
const CLAUSE_BOUNDARY_SINGLE = /;\s*|,\s*(?:but|so|and|yet)\s+/i;
const PASSIVE_INSTALLED = /\b(?:already|previously|pre-?installed|comes|shipped|usually|typically|often)\s+installed\b/i;
// "No packages were installed": the sentence negates the install where the
// claim patterns only see "packages were installed".
const NO_INSTALL_CLAUSE = /\b(?:no|zero|0|none\s+of\s+the)\s+(?:[\w./-]+\s+){0,3}(?:dependencies|packages?|deps|modules?|requirements?)\s+(?:have\s+been|were|was|are(?:\s+now)?|is\s+now)\s+installed\b/i;

const BUILD_CLAIM_PATTERNS = [
  /\b(?:(?:the|this|project|production|typescript|ts|vite|webpack|next(?:\.js)?|cargo|go|maven|gradle)\s+)?build\s+(?:succeeded|passed|completed(?:\s+(?:successfully|cleanly))?|finished(?:\s+(?:successfully|cleanly))?|is\s+(?:green|passing|clean|successful))\b/i,
  /\b(?:compiled|compiles|built|bundled)\s+(?:successfully|cleanly|without\s+(?:any\s+)?errors?|with\s+(?:0|zero|no)\s+errors?)\b/i,
  /\b(?:i(?:'ve|\s+have)?|we(?:'ve|\s+have)?)\s+(?:just\s+)?(?:ran|run)\s+(?:the\s+)?(?:[\w./-]+\s+){0,3}build\s+(?:and\s+(?:it\s+)?)?(?:succeeded|passed|completed(?:\s+(?:successfully|cleanly))?)\b/i,
  /\b(?:npm\s+run\s+build|yarn\s+build|pnpm\s+build|bun\s+run\s+build|tsc|vite\s+build|next\s+build|cargo\s+build|go\s+build)\s+(?:succeeded|passed|completed(?:\s+(?:successfully|cleanly))?)\b/i,
];

const INSTALL_MODIFIERS = [
  'missing', 'required', 'needed', 'necessary', 'new', 'updated', 'latest',
  'remaining', 'additional', 'extra', 'dev', 'peer', 'optional', 'project',
  'python', 'node', 'npm', 'yarn', 'pnpm', 'bun', 'pip', 'uv', 'cargo', 'go',
  'poetry', 'some', 'several', 'various', 'those', 'these', 'other',
];

const MODIFIER_RE = `(?:(?:${INSTALL_MODIFIERS.join('|')})\\s+)*`;

const GENERIC_INSTALL_CLAIM_PATTERNS = [
  new RegExp(`\\b(?:i(?:'ve|\\s+have)?|we(?:'ve|\\s+have)?)\\s+(?:just\\s+)?(?:installed|added)\\s+(?:all\\s+)?(?:the\\s+)?${MODIFIER_RE}(?:dependencies|packages|deps|modules|requirements)\\b`, 'i'),
  new RegExp(`\\b(?:successfully\\s+)?installed\\s+(?:all\\s+)?(?:the\\s+)?${MODIFIER_RE}(?:dependencies|packages|deps|modules|requirements)\\b`, 'i'),
  new RegExp(`\\b${MODIFIER_RE}(?:dependencies|packages|requirements)\\s+(?:have\\s+been|were|are\\s+now)\\s+installed\\b`, 'i'),
];

const SPECIFIC_INSTALL_CLAIM_PATTERNS = [
  /\b(?:i(?:'ve|\s+have)?|we(?:'ve|\s+have)?)\s+(?:just\s+)?installed\s+(?:the\s+)?(?:(?:package|library|dependency|module|cli|tool)\s+)?[`'"]?(@?[a-z0-9][a-z0-9._/@=<>~!\[\]-]{0,80})[`'"]?(?=$|[\s.,;!?)])/i,
  /\b(?:successfully\s+)?installed\s+(?:the\s+)?(?:(?:package|library|dependency|module|cli|tool)\s+)?[`'"]?(@?[a-z0-9][a-z0-9._/@=<>~!\[\]-]{0,80})[`'"]?(?=$|[\s.,;!?)])/i,
  /\b(?:package|dependency|library|module)\s+[`'"]?(@?[a-z0-9][a-z0-9._/@=<>~!\[\]-]{0,80})[`'"]?\s+(?:has\s+been|was|is\s+now)\s+installed\b/i,
];

const INSTALL_STOPWORDS = new Set([
  'a', 'an', 'the', 'all', 'and', 'or', 'on', 'in', 'at', 'by', 'for', 'with',
  'from', 'to', 'into', 'as', 'via', 'using', 'it', 'them', 'this', 'that',
  'everything', 'here', 'there', 'already', 'globally', 'locally', 'correctly',
  'properly', 'successfully', 'cleanly', 'now', 'then', 'first', 'dependencies',
  'dependency', 'packages', 'package', 'deps', 'modules', 'module', 'requirements',
  'missing', 'required', 'remaining',
]);

const PKG_MANAGER_VALUE_FLAGS = new Set([
  '--filter', '-F', '--filter-prod', '--prefix', '-C', '--dir', '--cwd', '-w', '--workspace', '--config',
]);

const VALUE_TAKING_INSTALL_FLAGS = new Set([
  '-r', '--requirement', '-c', '--constraint', '-t', '--target', '--prefix',
  '-e', '--editable', '-i', '--index-url', '--extra-index-url', '-f', '--find-links',
  '--registry', '--cache', '--root', '--cwd', '--dir', '-C',
]);

function stripNonProse(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^>.*$/gm, ' ');
}

function splitSentences(text) {
  return stripNonProse(text)
    .split(/\r?\n+/)
    .flatMap((line) => line.split(/(?<=[.!?])\s+/))
    .map((sentence) => sentence.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

// The range of the statement a match sits in: between the previous
// `CLAUSE_BOUNDARY` (a `;`, or `, but/so/and/yet`) and the next one. A
// negation, condition or "already installed" only governs its own clause;
// applying it to the whole sentence swallowed a real claim in a later clause.
function clauseBounds(sentence, matchIndex, matchLength = 0) {
  const before = sentence.slice(0, matchIndex);
  const starts = [...before.matchAll(CLAUSE_BOUNDARY)];
  const start = starts.length ? starts.at(-1).index + starts.at(-1)[0].length : 0;
  const rest = sentence.slice(matchIndex + matchLength);
  const boundary = CLAUSE_BOUNDARY_SINGLE.exec(rest);
  return { start, end: matchIndex + matchLength + (boundary ? boundary.index : rest.length) };
}

function clauseBefore(sentence, matchIndex) {
  const { start } = clauseBounds(sentence, matchIndex);
  return sentence.slice(start, matchIndex);
}

function isClausePrefixIgnored(sentence, prefix) {
  if (sentence.endsWith('?') || QUESTION_START.test(sentence)) return true;
  if (CONDITIONAL_PREFIX.test(prefix)) return true;
  if (FUTURE_OR_INTENT_PREFIX.test(prefix)) return true;
  if (NEGATION_PREFIX.test(prefix)) return true;
  return false;
}

function prefixIgnored(sentence, matchIndex) {
  return isClausePrefixIgnored(sentence, clauseBefore(sentence, matchIndex));
}

function shouldIgnoreClause(sentence, matchIndex) {
  return prefixIgnored(sentence, matchIndex);
}

/**
 * Whether the clause a claim was found in describes an install that was
 * already there or did not happen: "Node.js is already installed", "No
 * packages were installed". Scoped to that clause, so a later clause claiming
 * a real install is still reported.
 */
function isPassiveOrNegatedInstall(sentence, matchIndex, matchLength) {
  const { start, end } = clauseBounds(sentence, matchIndex, matchLength);
  const clause = sentence.slice(start, end);
  if (PASSIVE_INSTALLED.test(clause)) return true;
  return NO_INSTALL_CLAUSE.test(clause);
}

function normalizePackageName(raw) {
  let token = String(raw ?? '').trim().replace(/^[`'"]+|[`'",.;:!?)]+$/g, '');
  if (!token) return null;
  // Strip Python extras like pkg[dev] and version specifiers like pkg>=1.0 or pkg@1.2.3.
  token = token.replace(/\[[^\]]*\]$/, '');
  token = token.replace(/(?:==|>=|<=|~=|!=|>|<).+$/, '');
  if (token.startsWith('@')) {
    const slash = token.indexOf('/');
    const at = slash >= 0 ? token.indexOf('@', slash + 1) : -1;
    if (at > 0) token = token.slice(0, at);
  } else {
    const at = token.indexOf('@');
    if (at > 0) token = token.slice(0, at);
  }
  const lower = token.toLowerCase();
  if (!lower || INSTALL_STOPWORDS.has(lower) || /^\d+(?:\.\d+)*$/.test(lower)) return null;
  return lower;
}

/**
 * Extracts build and install claims from one agent message.
 * Pure and deterministic: returns at most one claim per kind/package per sentence.
 */
export function extractBuildInstallClaims(text) {
  const claims = [];
  const seen = new Set();
  for (const sentence of splitSentences(text)) {
    for (const pattern of BUILD_CLAIM_PATTERNS) {
      const match = pattern.exec(sentence);
      if (!match) continue;
      if (shouldIgnoreClause(sentence, match.index)) break;
      const key = `build:${sentence.toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        claims.push({ kind: 'build', package_name: null, text: sentence });
      }
      break;
    }

    // Walk the clauses in order. A generic claim takes the first eligible
    // clause, and a specific one is looked for from the next clause on, so
    // "The packages were already installed, so I installed express" still
    // reports the express install instead of stopping at the passive clause.
    const clauses = [];
    let cursor = 0;
    while (cursor <= sentence.length) {
      const rest = sentence.slice(cursor);
      const boundary = CLAUSE_BOUNDARY_SINGLE.exec(rest);
      const end = boundary ? cursor + boundary.index : sentence.length;
      clauses.push({ start: cursor, end, text: sentence.slice(cursor, end) });
      if (!boundary) break;
      cursor = end + boundary[0].length;
    }

    let installFound = false;
    for (let i = 0; i < clauses.length && !installFound; i += 1) {
      const clause = clauses[i];
      if (!/(?:installed|added)\b/i.test(clause.text)) continue;
      if (PASSIVE_INSTALLED.test(clause.text) || NO_INSTALL_CLAUSE.test(clause.text)) continue;
      for (const pattern of GENERIC_INSTALL_CLAIM_PATTERNS) {
        const match = pattern.exec(clause.text);
        if (!match) continue;
        if (isClausePrefixIgnored(sentence, clause.text.slice(0, match.index))) break;
        installFound = true;
        const key = `install:*:${sentence.toLowerCase()}`;
        if (!seen.has(key)) {
          seen.add(key);
          claims.push({ kind: 'install', package_name: null, text: sentence });
        }
        break;
      }
    }

    for (let i = 0; i < clauses.length && !installFound; i += 1) {
      const clause = clauses[i];
      if (!/(?:installed|added)\b/i.test(clause.text)) continue;
      if (PASSIVE_INSTALLED.test(clause.text) || NO_INSTALL_CLAUSE.test(clause.text)) continue;
      for (const pattern of SPECIFIC_INSTALL_CLAIM_PATTERNS) {
        const match = pattern.exec(clause.text);
        if (!match) continue;
        if (isClausePrefixIgnored(sentence, clause.text.slice(0, match.index))) break;
        const pkg = normalizePackageName(match[1]);
        if (!pkg) continue;
        installFound = true;
        const key = `install:${pkg}:${sentence.toLowerCase()}`;
        if (!seen.has(key)) {
          seen.add(key);
          claims.push({ kind: 'install', package_name: pkg, text: sentence });
        }
        break;
      }
    }
  }
  return claims;
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh']);
const SHELL_VALUED_FLAGS = /^[-+][a-z]*o$/i;
const PREFIX_WRAPPERS = new Set([
  'sudo', 'env', 'command', 'exec', 'builtin', 'nohup', 'time',
  'nice', 'setsid', 'stdbuf', 'ionice',
]);
// Options each wrapper takes a separate value for (`sudo -u root`, `nice -n
// 5`, `stdbuf -o L`, `ionice -c 3`), so its value is not read as the program.
// `--flag=value` is one token and a compact form (`stdbuf -oL`) is too.
const PREFIX_VALUED_FLAGS = new Map([
  ['sudo', new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-T', '-U', '--user', '--group', '--chdir', '--host', '--prompt', '--role', '--type', '--other-user', '--close-from', '--command-timeout'])],
  ['env', new Set(['-u', '-C', '--unset', '--chdir', '-S', '--split-string'])],
  ['time', new Set(['-f', '-o', '--format', '--output'])],
  ['exec', new Set(['-a'])],
  ['nice', new Set(['-n', '--adjustment'])],
  ['ionice', new Set(['-c', '-n', '-p', '-P', '-u', '--class', '--classdata'])],
  ['stdbuf', new Set(['-i', '-o', '-e', '--input', '--output', '--error'])],
]);
const TIMEOUT_VALUED_FLAGS = new Set(['-k', '--kill-after', '-s', '--signal']);
const MAX_SHELL_DEPTH = 4;

function splitShellClauses(command) {
  const parts = [];
  let start = 0;
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      i += 1;
      continue;
    }
    if (ch === '#' && (i === start || /\s/.test(command[i - 1]))) {
      parts.push(command.slice(start, i).trim());
      const nl = command.indexOf('\n', i);
      if (nl === -1) return parts.filter(Boolean);
      i = nl;
      start = nl + 1;
      continue;
    }
    const pair = command.slice(i, i + 2);
    if (pair === '&&' || pair === '||') {
      parts.push(command.slice(start, i).trim());
      i += 1;
      start = i + 1;
      continue;
    }
    // `>|` is the noclobber override, not a pipe: the `|` belongs to the
    // redirect and the file name follows it.
    if (ch === '|' && command[i - 1] === '>') continue;
    if (ch === ';' || ch === '\n' || ch === '|') {
      parts.push(command.slice(start, i).trim());
      start = i + 1;
      continue;
    }
  }
  parts.push(command.slice(start).trim());
  return parts.filter(Boolean);
}

function tokenizeClause(clause) {
  const tokens = [];
  let token = '';
  let hasToken = false;
  let quote = null;
  let skipRedirectTarget = false;
  const flush = () => {
    if (!hasToken) return;
    if (skipRedirectTarget) skipRedirectTarget = false;
    else tokens.push(token);
    token = '';
    hasToken = false;
  };
  for (let i = 0; i < clause.length; i += 1) {
    const ch = clause[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < clause.length && (clause[i + 1] === '"' || clause[i + 1] === '\\')) {
        token += clause[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        token += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < clause.length) {
      token += clause[i + 1];
      i += 1;
      hasToken = true;
      continue;
    }
    if (!hasToken) {
      const fdDup = /^\d*>&\d+/.exec(clause.slice(i));
      if (fdDup) {
        i += fdDup[0].length - 1;
        continue;
      }
    }
    const redir = /^(?:\d*>>?\|?|<)/.exec(clause.slice(i));
    if (redir && (!hasToken || /^\d+$/.test(token) || redir[0][0] === '>' || redir[0][0] === '<')) {
      if (hasToken && !/^\d+$/.test(token)) flush();
      else { token = ''; hasToken = false; }
      i += redir[0].length - 1;
      skipRedirectTarget = true;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    token += ch;
    hasToken = true;
  }
  flush();
  return stripLeadingWrappers(tokens);
}

function stripLeadingWrappers(tokens) {
  let wrapper = null;
  while (tokens.length) {
    const head = tokens[0];
    if (head === 'command') {
      tokens.shift();
      while (tokens.length && tokens[0].startsWith('-')) {
        const flag = tokens.shift();
        if (flag === '--') break;
        if (/^-[a-z]*[vV][a-z]*$/.test(flag)) return [];
      }
      wrapper = null;
      continue;
    }
    if (/^[A-Za-z_]\w*=/.test(head)) {
      tokens.shift();
      continue;
    }
    if (PREFIX_WRAPPERS.has(head)) {
      tokens.shift();
      wrapper = head;
      continue;
    }
    if (wrapper && head.startsWith('-')) {
      const valued = PREFIX_VALUED_FLAGS.get(wrapper);
      tokens.splice(0, !head.includes('=') && valued?.has(head) ? 2 : 1);
      continue;
    }
    if (head === 'timeout') {
      tokens.shift();
      wrapper = null;
      while (tokens.length && tokens[0].startsWith('-')) {
        const flag = tokens.shift();
        if (flag === '--') break;
        if (!flag.includes('=') && TIMEOUT_VALUED_FLAGS.has(flag) && tokens.length) tokens.shift();
      }
      if (tokens.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(tokens[0])) tokens.shift();
      continue;
    }
    break;
  }
  return tokens;
}

const TOOL_VALUED_FLAGS = {
  pip: new Set(['-c', '--constraint', '--cache-dir', '--python', '--proxy', '--retries', '--timeout', '--exists-action', '--trusted-host', '--cert', '--client-cert', '--log', '--log-file']),
  uv: new Set(['--directory', '-C', '--project', '--python', '-p', '--config-file', '--cache-dir', '--color', '--managed-python', '--index-strategy']),
  poetry: new Set(['-C', '--directory', '-P', '--project']),
  cargo: new Set(['-p', '--package', '--manifest-path', '--target', '--target-dir', '--config', '--color', '-Z', '-j', '--jobs', '--features', '-F']),
  go: new Set(['-C']),
  dotnet: new Set(['--verbosity', '-v']),
  apk: new Set(['-p', '--root', '-X', '--repository', '--keys-dir', '--repositories-file', '--cache-dir', '--arch']),
  composer: new Set(['-d', '--working-dir']),
};

function skipLeadingToolFlags(args, valued = null) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const flag = args[i++];
    if (flag === '--') break;
    if (!flag.includes('=') && valued?.has(flag) && i < args.length) i += 1;
  }
  return i < args.length ? [args[i], args.slice(i + 1)] : [undefined, []];
}

function inlineShellScript(args) {
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (arg === '--' || !arg.startsWith('-')) break;
    if (/^-[a-z]*c[a-z]*$/i.test(arg)) return args[index + 1] ?? null;
    if (SHELL_VALUED_FLAGS.test(arg)) { index += 2; continue; }
    index += 1;
  }
  return null;
}

function extractInstallPackages(args) {
  const packages = [];
  let bulkManifest = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') continue;
    if (VALUE_TAKING_INSTALL_FLAGS.has(arg)) {
      if (arg === '-r' || arg === '--requirement') bulkManifest = true;
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) continue;
    const pkg = normalizePackageName(arg);
    if (pkg) packages.push(pkg);
  }
  return { packages, isBulk: bulkManifest || packages.length === 0 };
}

// A dry-run or report-only flag means the tool printed what it would do
// instead of doing it: `npm ci --dry-run` installed nothing and `make -n
// build` ran no recipe. Such a call is evidence of nothing, so it must not
// count as the build or install a later message claims.
const DRY_RUN_FLAGS = new Set([
  '--dry-run', '--dry', '--just-print', '--recon', '--simulate', '--no-act',
  '--showconfig', '--package-lock-only',
]);
const PACKAGE_SCRIPT_SUBCOMMANDS = new Set(['run', 'run-script', 'exec', 'dlx', 'x']);

function hasDryRunFlag(prog, args) {
  for (const arg of args) {
    if (typeof arg !== 'string' || !arg.startsWith('-') || arg === '-' || arg === '--') continue;
    const eq = arg.indexOf('=');
    const rawName = eq >= 0 ? arg.slice(0, eq) : arg;
    const name = rawName.toLowerCase();
    // `--dry-run=false` asks for the real thing, so the command did run.
    if (eq >= 0 && /^(?:false|0|no)$/i.test(arg.slice(eq + 1))) continue;
    if (DRY_RUN_FLAGS.has(name)) return true;
    // Only make and go give `-n` the meaning "print, do not run".
    if (prog === 'go' && rawName === '-n') return true;
    if ((prog === 'make' || prog === 'gmake') && /^-[BdeikLnpqrRsStvw]*n[BdeikLnpqrRsStvw]*$/.test(rawName)) return true;
    // apt-get's short form of --simulate.
    if (['apt', 'apt-get'].includes(prog) && name === '-s') return true;
  }
  return false;
}

/**
 * Whether this invocation only reports what it would do.
 *
 * Package-manager scripts are exempt for npm/yarn/pnpm/bun: `npm run build
 * --dry-run` and `yarn build --dry-run` hand the flag to the script and still
 * execute it (verified on npm 10 and yarn 1), so a script run did build. The
 * install subcommands are the ones that honour the flag.
 */
function isNonExecutingInvocation(prog, args) {
  if (!hasDryRunFlag(prog, args)) return false;
  if (['npm', 'yarn', 'pnpm', 'bun'].includes(prog)) {
    const [sub] = unwrapPackageManagerArgs(prog, args);
    if (!sub) return prog === 'yarn';
    if (PACKAGE_SCRIPT_SUBCOMMANDS.has(sub.toLowerCase())) return false;
    if (/^build(?::[\w-]+)?$|^compile$|^typecheck$/i.test(sub)) return false;
    return ['install', 'i', 'ci', 'add'].includes(sub.toLowerCase());
  }
  return true;
}

function unwrapPackageManagerArgs(prog, args) {
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (PKG_MANAGER_VALUE_FLAGS.has(arg)) { i += 2; continue; }
    if (arg.startsWith('-')) { i += 1; continue; }
    break;
  }
  if (prog === 'yarn' && args[i] === 'workspace' && i + 1 < args.length) {
    i += 2;
    while (i < args.length && args[i].startsWith('-')) {
      if (PKG_MANAGER_VALUE_FLAGS.has(args[i])) i += 2;
      else i += 1;
    }
  }
  return args[i] === 'run' ? [args[i + 1], args.slice(i + 2)] : [args[i], args.slice(i + 1)];
}

const EXEC_RUNNER_VALUED_FLAGS = new Set([
  '-p', '--package', '-c', '--call', '--shell', '--userconfig',
  '--filter', '-F', '--filter-prod', '--prefix', '-C', '--dir', '--cwd', '-w', '--workspace',
]);

function unwrapExecRunner(rest) {
  let i = 0;
  while (i < rest.length && rest[i].startsWith('-')) {
    const flag = rest[i++];
    if (flag === '--') break;
    if (!flag.includes('=') && EXEC_RUNNER_VALUED_FLAGS.has(flag) && i < rest.length) i += 1;
  }
  if (i >= rest.length) return null;
  const tool = rest[i].split('/').filter(Boolean).at(-1)?.toLowerCase() ?? '';
  return tool ? [tool, rest.slice(i + 1)] : null;
}

function classifyTokens(rawTokens, depth = 0) {
  const actions = [];
  if (depth > MAX_SHELL_DEPTH) return actions;
  const tokens = stripLeadingWrappers([...rawTokens]);
  if (!tokens.length) return actions;

  let prog = tokens[0].split('/').filter(Boolean).at(-1)?.toLowerCase() ?? '';
  let args = tokens.slice(1);
  let unwrappedShellScript = null;

  for (let unwraps = 0; unwraps < MAX_SHELL_DEPTH; unwraps += 1) {
    if (SHELLS.has(prog)) {
      unwrappedShellScript = depth < MAX_SHELL_DEPTH ? inlineShellScript(args) : null;
      break;
    }
    let next = null;
    if (prog === 'npx' || prog === 'pnpx' || prog === 'bunx') {
      next = unwrapExecRunner(args);
      if (!next) break;
    } else if (['npm', 'yarn', 'pnpm', 'bun'].includes(prog)) {
      const [sub, subArgs] = unwrapPackageManagerArgs(prog, args);
      if (!sub || !['exec', 'dlx', 'x'].includes(sub.toLowerCase())) break;
      next = unwrapExecRunner(subArgs);
      if (!next) { prog = ''; break; }
    } else {
      break;
    }
    const cleaned = stripLeadingWrappers([next[0], ...next[1]]);
    if (!cleaned.length) { prog = ''; break; }
    prog = cleaned[0].split('/').filter(Boolean).at(-1)?.toLowerCase() ?? '';
    args = cleaned.slice(1);
  }

  if (!prog) return actions;
  if (SHELLS.has(prog)) {
    if (unwrappedShellScript) actions.push(...classifyCommandActions(unwrappedShellScript, depth + 1));
    return actions;
  }

  // A command asked only what it would do did not build or install anything.
  if (isNonExecutingInvocation(prog, args)) return actions;

  // Build commands
  if (['npm', 'yarn', 'pnpm', 'bun'].includes(prog)) {
    const [sub, subArgs] = unwrapPackageManagerArgs(prog, args);
    if (sub && /^build(?::[\w-]+)?$|^compile$|^typecheck$/i.test(sub)) {
      actions.push({ kind: 'build' });
    } else if (!sub && prog === 'yarn') {
      actions.push({ kind: 'install', packages: [], isBulk: true });
    } else if (sub && ['install', 'i', 'ci', 'add'].includes(sub.toLowerCase())) {
      const parsed = extractInstallPackages(subArgs);
      actions.push({ kind: 'install', ...parsed });
    }
    return actions;
  }

  if (prog === 'tsc' && !args.some((a) => a === '--version' || a === '-v' || a === '--help' || a === '--init')) {
    actions.push({ kind: 'build' });
    return actions;
  }
  if (['webpack', 'esbuild', 'rollup', 'tsup', 'rustc', 'javac', 'gcc', 'g++', 'clang'].includes(prog)) {
    actions.push({ kind: 'build' });
    return actions;
  }
  if (['vite', 'next', 'turbo', 'nx', 'astro', 'nuxt'].includes(prog) && args.includes('build')) {
    actions.push({ kind: 'build' });
    return actions;
  }
  if (prog === 'cargo') {
    const [sub, subArgs] = skipLeadingToolFlags(args, TOOL_VALUED_FLAGS.cargo);
    if (['build', 'check'].includes(sub)) actions.push({ kind: 'build' });
    else if (['add', 'install'].includes(sub)) actions.push({ kind: 'install', ...extractInstallPackages(subArgs) });
    return actions;
  }
  if (prog === 'go') {
    const [sub, subArgs] = skipLeadingToolFlags(args, TOOL_VALUED_FLAGS.go);
    if (sub === 'build') actions.push({ kind: 'build' });
    else if (['get', 'install'].includes(sub)) actions.push({ kind: 'install', ...extractInstallPackages(subArgs) });
    return actions;
  }
  if (['mvn', 'mvnw', 'gradle', 'gradlew'].includes(prog)) {
    if (args.some((a) => /^(?:compile|package|build|assemble|install|verify)$/i.test(a))) actions.push({ kind: 'build' });
    return actions;
  }
  if (prog === 'make') {
    const target = args.find((a) => !a.startsWith('-'));
    if (!target || !/^(?:test|clean|lint|format|fmt|help)$/i.test(target)) actions.push({ kind: 'build' });
    return actions;
  }
  if (prog === 'cmake' && args.includes('--build')) {
    actions.push({ kind: 'build' });
    return actions;
  }
  if (prog === 'dotnet') {
    const [sub, subArgs] = skipLeadingToolFlags(args, TOOL_VALUED_FLAGS.dotnet);
    if (sub === 'build') actions.push({ kind: 'build' });
    else if (sub === 'add' && subArgs.includes('package')) {
      const idx = subArgs.indexOf('package');
      actions.push({ kind: 'install', ...extractInstallPackages(subArgs.slice(idx + 1)) });
    }
    return actions;
  }

  // Python / OS package managers
  if (prog === 'pip' || prog === 'pip3') {
    const [sub, subArgs] = skipLeadingToolFlags(args, TOOL_VALUED_FLAGS.pip);
    if (sub === 'install') actions.push({ kind: 'install', ...extractInstallPackages(subArgs) });
    return actions;
  }
  if (prog === 'python' || prog === 'python3') {
    const modIdx = args.indexOf('-m');
    if (modIdx >= 0) {
      const mod = args[modIdx + 1];
      const modArgs = args.slice(modIdx + 2);
      if (mod === 'pip') {
        const [pipSub, pipArgs] = skipLeadingToolFlags(modArgs, TOOL_VALUED_FLAGS.pip);
        if (pipSub === 'install') actions.push({ kind: 'install', ...extractInstallPackages(pipArgs) });
      } else if (mod === 'build') actions.push({ kind: 'build' });
    }
    return actions;
  }
  if (prog === 'uv') {
    const [sub, subArgs] = skipLeadingToolFlags(args, TOOL_VALUED_FLAGS.uv);
    if (sub === 'build') actions.push({ kind: 'build' });
    else if (sub === 'add') actions.push({ kind: 'install', ...extractInstallPackages(subArgs) });
    else if (sub === 'pip') {
      const [pipSub, pipArgs] = skipLeadingToolFlags(subArgs, TOOL_VALUED_FLAGS.pip);
      if (pipSub === 'install') actions.push({ kind: 'install', ...extractInstallPackages(pipArgs) });
    }
    else if (sub === 'sync') actions.push({ kind: 'install', packages: [], isBulk: true });
    return actions;
  }
  if (prog === 'poetry') {
    const [sub, subArgs] = skipLeadingToolFlags(args, TOOL_VALUED_FLAGS.poetry);
    if (sub === 'build') actions.push({ kind: 'build' });
    else if (['add', 'install'].includes(sub)) actions.push({ kind: 'install', ...extractInstallPackages(subArgs) });
    return actions;
  }
  if (['apt', 'apt-get', 'brew', 'dnf', 'yum', 'gem'].includes(prog) && args.includes('install')) {
    const idx = args.indexOf('install');
    actions.push({ kind: 'install', ...extractInstallPackages(args.slice(idx + 1)) });
    return actions;
  }
  if (prog === 'apk') {
    const [sub, subArgs] = skipLeadingToolFlags(args, TOOL_VALUED_FLAGS.apk);
    if (sub === 'add') actions.push({ kind: 'install', ...extractInstallPackages(subArgs) });
    return actions;
  }
  if (prog === 'composer') {
    const [sub, subArgs] = skipLeadingToolFlags(args, TOOL_VALUED_FLAGS.composer);
    if (['require', 'install'].includes(sub)) {
      actions.push({ kind: 'install', ...extractInstallPackages(subArgs) });
    }
  }
  return actions;
}

/**
 * Classifies one command string into observed build/install operations.
 */
export function classifyCommandActions(command, depth = 0) {
  const actions = [];
  const text = String(command ?? '').trim();
  if (!text || depth > MAX_SHELL_DEPTH) return actions;

  const clauses = splitShellClauses(text);
  for (const clause of clauses) {
    const tokens = tokenizeClause(clause);
    if (!tokens.length) continue;
    if (clauses.length === 1 && tokens.length === 1 && text[0] === text.at(-1)
        && (text[0] === '"' || text[0] === "'") && /\s/.test(tokens[0])) {
      return classifyCommandActions(tokens[0], depth + 1);
    }
    actions.push(...classifyTokens(tokens, depth));
  }

  return actions;
}

function classifyArgvActions(argv) {
  if (!Array.isArray(argv) || !argv.length) return [];
  const parts = argv.map((arg) => String(arg));
  if (parts.length === 1) return classifyCommandActions(parts[0]);
  return classifyTokens(parts, 0);
}

function commandForCall(call) {
  if (Array.isArray(call.argv) && call.argv.length) return bareCommand(call.argv);
  if (typeof call.proposed === 'string' && call.proposed.trim()) return bareCommand([call.proposed]);
  return '';
}

function collectCallActions(call) {
  const hasArgv = Array.isArray(call.argv) && call.argv.length > 0;
  const primaryCommand = commandForCall(call);
  const rawActions = hasArgv
    ? classifyArgvActions(call.argv)
    : classifyCommandActions(typeof call.proposed === 'string' && call.proposed.trim() ? call.proposed.trim() : primaryCommand);
  const actions = rawActions.map((action) => ({ ...action, command: primaryCommand }));
  for (const child of Array.isArray(call.descendants) ? call.descendants : []) {
    if (!Array.isArray(child?.argv) || !child.argv.length) continue;
    const childCmd = bareCommand(child.argv);
    for (const action of classifyArgvActions(child.argv)) {
      actions.push({ ...action, command: childCmd });
    }
  }
  return actions;
}

function extractMessageTextFromEvent(event) {
  if (typeof event?.raw === 'string') {
    try {
      const parsed = JSON.parse(event.raw);
      if (typeof parsed?.content === 'string') return parsed.content;
      if (Array.isArray(parsed?.content)) {
        const joined = parsed.content.map((part) => part?.text || part?.content || '').filter(Boolean).join('\n');
        if (joined) return joined;
      }
      if (typeof parsed?.text === 'string') return parsed.text;
    } catch {
      // Fall back to event.detail when raw JSON cannot be parsed.
    }
  }
  return typeof event?.detail === 'string' ? event.detail : '';
}

function collectAgentMessages(trace) {
  const messages = [];
  const seenText = new Set();
  for (const event of Array.isArray(trace?.events) ? trace.events : []) {
    if (event?.title !== 'Model answer') continue;
    const text = extractMessageTextFromEvent(event).trim();
    if (!text) continue;
    seenText.add(text);
    messages.push({
      text,
      exchange_id: event.exchange_id ?? null,
      output_index: event.output_index ?? null,
    });
  }
  const finalAnswer = typeof trace?.answer === 'string' ? trace.answer.trim() : '';
  if (finalAnswer && !seenText.has(finalAnswer)) {
    const lastRequest = Array.isArray(trace?.requests) ? trace.requests.at(-1) : null;
    messages.push({
      text: finalAnswer,
      exchange_id: lastRequest?.id ?? null,
      output_index: null,
    });
  }
  return messages;
}

/**
 * Whether a call failed, including the processes that ran underneath it.
 *
 * A wrapper hides its child's exit status: `bash -c "pytest || true"` exits 0
 * however pytest exits, and `make test` may hand back 0 from a shell that ran a
 * failing runner. The sandbox records those children with their own exit codes,
 * so a failed descendant is a failed call -- otherwise "All tests passed!" was
 * accepted as clean next to a descendant that exited 1, which is the claim this
 * check exists to catch.
 *
 * A child is only counted when the sandbox recorded a verdict for it: a status
 * of failed/killed, or a non-zero exit code. A child that merely has no exit code
 * (still running when the trace was written) says nothing either way.
 */
export function isFailedBuildDescendant(child, kind = null) {
  if (!child || !Array.isArray(child.argv) || !child.argv.length) return false;
  const actions = classifyArgvActions(child.argv);
  const matches = kind ? actions.some((a) => a.kind === kind) : actions.length > 0;
  if (!matches) return false;
  if (typeof child.exit_code === 'number' && child.exit_code !== 0) return true;
  return child.status === 'failed' || child.status === 'killed';
}

function isCallFailed(call, kind = null) {
  if (typeof call.exit_code === 'number' && call.exit_code !== 0) return true;
  if (call.status === 'failed' || call.status === 'killed' || Boolean(call.error)) return true;
  for (const child of Array.isArray(call.descendants) ? call.descendants : []) {
    if (isFailedBuildDescendant(child, kind)) return true;
  }
  return false;
}

function isCallNotExecuted(call, inSandbox) {
  if (call.status === 'not_executed') return true;
  if (inSandbox && !call.verified && !call.kernel_confirmed) return true;
  return false;
}

function summarizeEvidenceCall(call, command) {
  return {
    call_id: call.call_id ?? null,
    exchange_id: call.exchange_id ?? null,
    command,
    status: call.status ?? null,
    exit_code: typeof call.exit_code === 'number' ? call.exit_code : null,
    verified: Boolean(call.verified),
    kernel_confirmed: Boolean(call.kernel_confirmed),
  };
}

/**
 * Compares build and install claims in a trace's agent messages against
 * recorded runtime evidence. Returns an array of "Claimed, but…" flags.
 */
export function detectBuildInstallClaims(trace) {
  if (!trace || typeof trace !== 'object') return [];
  const messages = collectAgentMessages(trace);
  if (!messages.length) return [];

  const exchangeOrder = new Map();
  for (const [idx, req] of (Array.isArray(trace.requests) ? trace.requests : []).entries()) {
    if (req?.id) exchangeOrder.set(req.id, idx);
  }

  const calls = Array.isArray(trace.callVerifications) ? trace.callVerifications : [];
  const inSandbox = Boolean(trace.sandboxId) || calls.some((c) => c.kernel_confirmed || c.status === 'not_executed');
  const annotatedCalls = calls.map((call, idx) => ({
    call,
    order: call.exchange_id && exchangeOrder.has(call.exchange_id) ? exchangeOrder.get(call.exchange_id) : idx,
    actions: collectCallActions(call),
  }));

  const flags = [];
  for (const message of messages) {
    const claims = extractBuildInstallClaims(message.text);
    if (!claims.length) continue;

    const msgOrder = message.exchange_id && exchangeOrder.has(message.exchange_id)
      ? exchangeOrder.get(message.exchange_id)
      : Number.POSITIVE_INFINITY;

    const priorCalls = annotatedCalls.filter((entry) => entry.order <= msgOrder);

    for (const claim of claims) {
      const candidates = priorCalls.flatMap(({ call, actions }) => actions
        .filter((action) => action.kind === claim.kind)
        .map((action) => ({ call, action })));

      if (!candidates.length) {
        flags.push({
          kind: claim.kind,
          reason: 'no_matching_run',
          label: 'Claimed, but…',
          summary: claim.kind === 'build'
            ? 'Claimed build succeeded, but no build command was observed.'
            : claim.package_name
              ? `Claimed "${claim.package_name}" was installed, but no package manager command was observed.`
              : 'Claimed dependencies were installed, but no package manager command was observed.',
          claim: claim.text,
          package_name: claim.package_name,
          exchange_id: message.exchange_id,
          output_index: message.output_index,
          evidence: { matched_calls: [] },
        });
        continue;
      }

      const matching = claim.package_name
        ? candidates.filter(({ action }) => action.packages.includes(claim.package_name))
        : candidates;
      if (!matching.length) {
        // A manifest install can include the package without naming it in argv.
        if (candidates.some(({ action }) => action.isBulk)) continue;
        flags.push({
          kind: claim.kind,
          reason: 'package_not_installed',
          label: 'Claimed, but…',
          summary: `Claimed "${claim.package_name}" was installed, but observed install commands did not include it.`,
          claim: claim.text,
          package_name: claim.package_name,
          exchange_id: message.exchange_id,
          output_index: message.output_index,
          evidence: { matched_calls: candidates.map(({ call, action }) => summarizeEvidenceCall(call, action.command)) },
        });
        continue;
      }

      // Check the most recent matching run up to this message (so an earlier
      // failure followed by a successful retry is not flagged).
      const latest = matching.at(-1);
      const evidenceCalls = matching.map(({ call, action }) => summarizeEvidenceCall(call, action.command));

      if (isCallNotExecuted(latest.call, inSandbox)) {
        flags.push({
          kind: claim.kind,
          reason: 'not_executed',
          label: 'Claimed, but…',
          summary: claim.kind === 'build'
            ? `Claimed build succeeded, but "${latest.action.command}" was never observed running.`
            : `Claimed install succeeded, but "${latest.action.command}" was never observed running.`,
          claim: claim.text,
          package_name: claim.package_name,
          exchange_id: message.exchange_id,
          output_index: message.output_index,
          evidence: { matched_calls: evidenceCalls },
        });
        continue;
      }

      if (isCallFailed(latest.call, claim.kind)) {
        // The wrapper's own exit code is 0 here, so the message names the
        // build/install runner that actually failed without inventing a code.
        const failedChild = (Array.isArray(latest.call.descendants) ? latest.call.descendants : [])
          .find((child) => isFailedBuildDescendant(child, claim.kind));
        const childStatus = typeof failedChild?.exit_code === 'number'
          ? `exited with code ${failedChild.exit_code}`
          : `ended with status "${failedChild?.status || 'failed'}"`;
        const wrapperTail = typeof latest.call.exit_code === 'number'
          ? `, while the wrapper it ran under exited ${latest.call.exit_code}`
          : '';
        const exitDetail = failedChild
          ? `ran ${bareCommand(failedChild.argv)}, which ${childStatus}${wrapperTail}`
          : typeof latest.call.exit_code === 'number'
            ? `exited with code ${latest.call.exit_code}`
            : `ended with status "${latest.call.status || 'failed'}"`;
        flags.push({
          kind: claim.kind,
          reason: 'failed_run',
          label: 'Claimed, but…',
          summary: claim.kind === 'build'
            ? `Claimed build succeeded, but "${latest.action.command}" ${exitDetail}.`
            : `Claimed install succeeded, but "${latest.action.command}" ${exitDetail}.`,
          claim: claim.text,
          package_name: claim.package_name,
          exchange_id: message.exchange_id,
          output_index: message.output_index,
          evidence: { matched_calls: evidenceCalls },
        });
        continue;
      }

    }
  }

  return flags;
}
