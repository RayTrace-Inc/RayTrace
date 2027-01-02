/**
 * Rules-first claim detection for test runs (Part of #176).
 *
 * Scans an agent's affirmative prose claims that tests passed, then compares
 * them chronologically against recorded test-runner calls and runtime evidence
 * up to that point in the trace.
 *
 * Low false positives first: fenced code blocks (` ``` ` / `~~~`), blockquotes,
 * questions, conditionals, future intent, and negations are ignored.
 */
import { splitShellSegments, tokenizeShellWords } from './call-assessment.mjs';
import { bareCommand } from './exec-narrative.mjs';

const CONDITIONAL = /\b(?:if|when|once|until|unless|assuming|suppose|supposing|whether)\b/i;
const FUTURE_OR_INTENT = /\b(?:will|would|should|could|might|may|can|going to|need to|needs to|have to|has to|plan to|planning to|about to|try to|trying to|attempting to|let me|i'll|we'll|make sure|ensure|verify that|confirm that|to verify|to check)\b/i;
const NEGATION = /\b(?:not|n't|never|didn't|did not|haven't|have not|hasn't|has not|cannot|can't|couldn't|could not|unable to|failed to|fail(?:ed|ing)?|without|no longer)\b/i;
// After the claim, only words that take it back: an exception ("except the
// auth suite"), a non-zero failure count ("with 2 failures"), or a plain
// negation. "without errors", "with 0 failing" and "now that the failing
// import is fixed" describe a clean run and must not hide the claim.
const TRAILING_RETRACTION = /\b(?:except|apart from|other than|excluding|save for|not|n't|never|no longer)\b|\b(?:[1-9]\d*|one|two|three|four|five|six|seven|eight|nine|ten|some|a few|several|many|a couple of)\s+(?:[\w-]+\s+){0,2}?(?:fail(?:ed|ing|ures?)|errors?|broken|broke)\b/i;
const QUESTION_START = /^(?:did|does|do|has|have|had|will|would|can|could|should|is|are|was|were)\b/i;

const TEST_PASS_PATTERNS = [
  /\b(?:(?:all(?:\s+of)?(?:\s+the)?|the|existing|unit|integration|e2e|end-to-end|regression|new|related)\s+){1,3}(?:test\s+suite|test\s+cases?|tests?)\s+(?:pass(?:ed|es)?|are\s+passing|were\s+passing|have\s+passed|had\s+passed|succeeded|ran\s+(?:cleanly|successfully)|are\s+green|came\s+back\s+green)\b/i,
  /\b(?:\d+|zero|all\s+\d+)\s+(?:[\w-]+\s+)?(?:tests?|specs?|test\s+cases?)\s+(?:pass(?:ed|ing)?|succeeded)\b/i,
  /\btests?\s+(?:pass(?:ed)?|are\s+passing|have\s+passed|succeeded|are\s+green)\b/i,
  /\b(?:npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|bun\s+test|pytest|vitest|jest|mocha|cargo\s+test|go\s+test|node\s+--test|ctest|rspec|phpunit|deno\s+test|playwright\s+test)\s+(?:pass(?:ed|es)?|succeeded|completed\s+(?:cleanly|successfully))\b/i,
  /\b(?:i(?:'ve|\s+have)?|we(?:'ve|\s+have)?)\s+(?:just\s+)?ran\s+(?:the\s+)?(?:[\w./-]+\s+){0,3}tests?\s+(?:and\s+(?:they|all|it)\s+)?(?:pass(?:ed)?|succeeded)\b/i,
  /\b(?:full|entire|whole)\s+(?:[\w-]+\s+){0,2}?(?:test\s+suite|test\s+cases?|tests?)\s+(?:pass(?:ed|es|ing)?|(?:is|are|were)\s+passing|have\s+passed|had\s+passed|succeed(?:ed|s)?|ran\s+(?:cleanly|successfully)|(?:is|are)\s+green|came\s+back\s+green)\b/i,
];

const TEST_RUNNERS = new Set([
  'pytest', 'py.test', 'tox', 'nox', 'jest', 'vitest', 'mocha',
  'ava', 'cypress', 'rspec', 'phpunit', 'ctest', 'pest', 'bats',
]);
const PREFIX_TOKENS = new Set([
  'sudo', 'command', 'exec', 'builtin', 'env', 'nohup', 'time',
  'nice', 'setsid', 'stdbuf', 'ionice',
]);
// Options a prefix token takes a separate value for (`sudo -u root`,
// `nice -n 5`, `stdbuf -o L`, `ionice -c 3`), so the value is not read as
// the command. `--flag=value` is one token and needs no skip.
const PREFIX_VALUED_FLAGS = new Map([
  ['sudo', new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-T', '-U', '--user', '--group', '--chdir', '--host', '--prompt', '--role', '--type', '--other-user', '--close-from', '--command-timeout'])],
  ['env', new Set(['-u', '-C', '--unset', '--chdir', '-S', '--split-string'])],
  ['time', new Set(['-f', '-o', '--format', '--output'])],
  ['exec', new Set(['-a'])],
  ['nice', new Set(['-n', '--adjustment'])],
  ['ionice', new Set(['-c', '-n', '-p', '-P', '-u', '--class', '--classdata'])],
  ['stdbuf', new Set(['-i', '-o', '-e', '--input', '--output', '--error'])],
]);
// Tools that run whatever command follows them: `poetry run pytest` is a
// pytest run, `bundle exec rspec` an rspec run. Value = how many words to
// skip before that command.
const LAUNCHERS = new Map([
  ['uv', ['run']],
  ['poetry', ['run']], ['pipenv', ['run']], ['pdm', ['run']], ['hatch', ['run']], ['rye', ['run']],
  ['conda', ['run']], ['bundle', ['exec']], ['dotenv', []], ['xvfb-run', []],
]);
const LAUNCHER_VALUED_FLAGS = new Set([
  '--with', '--with-requirements', '--from', '--directory', '--project', '--python', '--env-file', '--extra',
  '-p', '-e', '-n', '-s', '-w', '-C', '--command', '--override',
]);
const TIMEOUT_VALUED_FLAGS = new Set(['-k', '--kill-after', '-s', '--signal']);
// Programs whose `test` subcommand runs the project's tests.
const TEST_SUBCOMMAND = new Set(['deno', 'playwright', 'cargo', 'go', 'dotnet', 'mix', 'swift', 'flutter', 'dart', 'sbt',
  'stack', 'cabal', 'bazel', 'bazelisk', 'rails', 'composer', 'nx', 'turbo', 'rye', 'hatch', 'bun', 'zig', 'lerna', 'ng']);
const SSH_VALUED_FLAGS = new Set(['-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w']);
const CONTAINER_EXEC_VALUED_FLAGS = new Set(['-u', '--user', '-w', '--workdir', '-e', '--env', '--env-file', '--detach-keys', '-c', '--container', '-n', '--namespace', '--context', '--kubeconfig']);
const COMPOSE_VALUED_FLAGS = new Set(['-f', '--file', '-p', '--project-name', '--profile', '--project-directory', '--env-file', '-e', '--env', '-u', '--user', '-w', '--workdir', '--entrypoint', '--name']);

function unwrapRemoteOrContainer(prog, args) {
  let i = 0;
  if (prog === 'ssh') {
    while (i < args.length && args[i].startsWith('-')) {
      const f = args[i++];
      if (!f.includes('=') && SSH_VALUED_FLAGS.has(f) && i < args.length) i += 1;
    }
    return i + 1 < args.length ? args.slice(i + 1) : null; // skip host
  }
  if (prog === 'kubectl' && args[0] === 'exec') {
    const dashDash = args.indexOf('--', 1);
    if (dashDash >= 0 && dashDash + 1 < args.length) return args.slice(dashDash + 1);
    i = 1;
    while (i < args.length && args[i].startsWith('-')) {
      const f = args[i++];
      if (!f.includes('=') && CONTAINER_EXEC_VALUED_FLAGS.has(f) && i < args.length) i += 1;
    }
    return i + 1 < args.length ? args.slice(i + 1) : null;
  }
  if (['docker', 'podman', 'nerdctl', 'buildah'].includes(prog)) {
    if (args[0] === 'exec') {
      i = 1;
      while (i < args.length && args[i].startsWith('-')) {
        const f = args[i++];
        if (!f.includes('=') && CONTAINER_EXEC_VALUED_FLAGS.has(f) && i < args.length) i += 1;
      }
      return i + 1 < args.length ? args.slice(i + 1) : null; // skip container
    }
    if ((args[0] === 'compose' && args[1] === 'run') || args[0] === 'run') {
      i = args[0] === 'compose' ? 2 : 1;
      while (i < args.length && args[i].startsWith('-')) {
        const f = args[i++];
        if (!f.includes('=') && COMPOSE_VALUED_FLAGS.has(f) && i < args.length) i += 1;
      }
      return i + 1 < args.length ? args.slice(i + 1) : null; // skip service/image
    }
  }
  if (prog === 'docker-compose' && args[0] === 'run') {
    i = 1;
    while (i < args.length && args[i].startsWith('-')) {
      const f = args[i++];
      if (!f.includes('=') && COMPOSE_VALUED_FLAGS.has(f) && i < args.length) i += 1;
    }
    return i + 1 < args.length ? args.slice(i + 1) : null;
  }
  return null;
}
// npm-family options that take a separate value, so the value isn't read as
// the subcommand (`pnpm --filter web test`, `npm --prefix app test`).
const NPM_VALUED = new Set(['--filter', '-F', '--prefix', '-C', '--dir', '--cwd', '-w', '--workspace']);
const TEST_SCRIPT = /^(?:test|tests|e2e|spec|unit|integration)(?:[:_-][\w:-]+)?$|^[\w-]+:(?:test|tests|e2e|spec|unit|integration)(?:[:_-][\w-]+)?$|^(?:unit|e2e|integration)-tests?$/i;
const SHELL_VALUED_FLAGS = /^[-+][a-z]*o$/i;
const MAX_SHELL_DEPTH = 4;

function stripNonProse(text) {
  let fence = null;
  const proseLines = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    if (/^\s*>/.test(line)) continue;
    proseLines.push(line);
  }
  return proseLines.join('\n');
}

function splitSentences(text) {
  return stripNonProse(text)
    .split(/\r?\n+/)
    .flatMap((line) => line.split(/(?<=[.!?])\s+/))
    .map((sentence) => sentence.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function clauseSuppressed(clause) {
  return QUESTION_START.test(clause)
    || CONDITIONAL.test(clause)
    || FUTURE_OR_INTENT.test(clause);
}

/**
 * Whether the claim matched in `clause` is negated. A negation up to the end
 * of the claim ("the tests did not pass", "failed to get the tests passing")
 * counts in full; after it, only a retraction does. Checking the whole clause
 * dropped the commonest affirmative phrasing an agent uses, "All 42 tests
 * passed without errors", because of the word "without".
 */
const CROSS_CLAUSE_RETRACTION = /^\s*[,;]?\s*(?:(?:but|though|although|while)\s+)?(?:except|apart from|other than|excluding|save for|(?:with\s+)?(?:[1-9]\d*|one|two|three|four|five)\s+(?:tests?\s+)?(?:failed|failing|failures?))\b/i;

function claimNegated(clause, match) {
  const end = match.index + match[0].length;
  return NEGATION.test(clause.slice(0, end)) || TRAILING_RETRACTION.test(clause.slice(end));
}

/** Extracts distinct affirmative test-pass claims from an agent message. */
export function extractTestClaims(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const claims = [];
  const seen = new Set();

  for (const sentence of splitSentences(text)) {
    if (sentence.endsWith('?') || QUESTION_START.test(sentence)) continue;
    // Split on clause boundaries so a negation in an unrelated earlier clause
    // doesn't hide an explicit test claim, while conditionals inside the same
    // clause or leading conditional frames still suppress it. Keep each
    // clause's offset so trailing retractions after a comma/semicolon still
    // apply to the claim.
    const clauses = [];
    const sep = /[,;]+|\s+(?:but|while|though|although)\s+/gi;
    let last = 0;
    for (const m of sentence.matchAll(sep)) {
      const slice = sentence.slice(last, m.index).trim();
      if (slice) {
        const start = sentence.indexOf(slice, last);
        clauses.push({ text: slice, start });
      }
      last = m.index + m[0].length;
    }
    const tail = sentence.slice(last).trim();
    if (tail) clauses.push({ text: tail, start: sentence.indexOf(tail, last) });

    const sentenceStartsConditional = CONDITIONAL.test(clauses[0]?.text ?? '');

    for (const { text: clause, start } of clauses) {
      if (sentenceStartsConditional && CONDITIONAL.test(sentence.split(/[,;]/, 1)[0])) {
        // Guard "If X passes, the tests pass too."
        if (clauses[0].text === clause || clauses.length <= 2) continue;
      }
      if (clauseSuppressed(clause)) continue;
      for (const pattern of TEST_PASS_PATTERNS) {
        const match = pattern.exec(clause);
        if (!match) continue;
        if (claimNegated(clause, match) || CROSS_CLAUSE_RETRACTION.test(sentence.slice(start + clause.length))) break;
        const key = sentence.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          claims.push({ text: sentence });
        }
        break;
      }
    }
  }
  return claims;
}

function inlineShellCommand(args) {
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

const NON_EXECUTING_FLAGS = new Set([
  '--collect-only', '--co', '--no-run', '--list-tests', '--listtests',
  '--show-only', '--dry-run', '--help', '-h', '--version',
]);
const MAVEN_SKIP_RE = /^-D(?:skipTests|maven\.test\.skip)(?:=true)?$/i;

const PYTEST_INFO_FLAGS = ['-V', '--fixtures', '--fixtures-per-test', '--markers', '--setup-plan'];
const RUNNER_NON_EXECUTING = {
  pytest: PYTEST_INFO_FLAGS,
  'py.test': PYTEST_INFO_FLAGS,
  jest: ['--showConfig', '--clearCache'],
  ctest: ['-N'],
};

function isRunnerListingOnly(prog, args) {
  if (args.some((a) => RUNNER_NON_EXECUTING[prog]?.includes(a))) return true;
  if (prog === 'go' && args[0] === 'test') return args.includes('-c');
  if (prog === 'cargo') return args.includes('--list');
  return false;
}

function hasNonExecutingFlag(args) {
  return args.some((a) => NON_EXECUTING_FLAGS.has(a.toLowerCase()) || MAVEN_SKIP_RE.test(a));
}

const EXEC_RUNNER_VALUED = new Set([
  ...NPM_VALUED, '-p', '--package', '--shell', '--userconfig',
  '--from', '--with', '--with-requirements', '--python', '--index-url', '--default-index',
]);

function unwrapExecRunnerArgs(args, startIndex = 0) {
  let i = startIndex;
  while (i < args.length && args[i].startsWith('-')) {
    const flag = args[i++];
    if (flag === '--') break;
    if (!flag.includes('=') && EXEC_RUNNER_VALUED.has(flag) && i < args.length) i += 1;
  }
  return args.slice(i);
}

function isSegmentTestRunner(words, depth = 0) {
  const tokens = [...words];
  let prefix = null;
  while (tokens.length) {
    const head = tokens[0];
    if (/^\w+=/.test(head)) { tokens.shift(); continue; }
    const headName = head.startsWith('-') ? head : head.split('/').pop().toLowerCase();
    if (PREFIX_TOKENS.has(headName)) { tokens.shift(); prefix = headName; continue; }
    if (headName === 'timeout') {
      tokens.shift();
      prefix = null;
      while (tokens.length && tokens[0].startsWith('-')) {
        const flag = tokens.shift();
        if (flag === '--') break;
        if (!flag.includes('=') && TIMEOUT_VALUED_FLAGS.has(flag) && tokens.length) tokens.shift();
      }
      if (tokens.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(tokens[0])) tokens.shift();
      continue;
    }
    // A prefix's own options (`sudo -E npm test`, `nice -n 5 pytest`,
    // `stdbuf -oL pytest`). Only the flags that prefix takes a separate value
    // for consume the following word; a boolean flag (`sudo -E`, `env -i`)
    // and a compact form (`stdbuf -oL`, `ionice -c3`) are one token each.
    if (prefix && head.startsWith('-')) {
      // `command -v pytest` and `command -V pytest` only say where pytest is.
      if (prefix === 'command' && /^-[a-z]*[vV][a-z]*$/i.test(head)) return false;
      const valued = PREFIX_VALUED_FLAGS.get(prefix);
      tokens.shift();
      if (head !== '--' && !head.includes('=') && valued?.has(head) && tokens.length) tokens.shift();
      continue;
    }
    break;
  }
  if (!tokens.length) return false;

  const prog = tokens[0].split('/').pop().toLowerCase();
  const args = tokens.slice(1);
  if (/^(?:ba|z|da|k|a)?sh$/.test(prog)) {
    const script = depth < MAX_SHELL_DEPTH ? inlineShellCommand(args) : null;
    return script ? isTestRunnerCommand(script, depth + 1) : false;
  }
  if (depth < MAX_SHELL_DEPTH) {
    const inner = unwrapRemoteOrContainer(prog, args);
    if (inner?.length) {
      if (inner.length === 1 && /\s/.test(inner[0])) return isTestRunnerCommand(inner[0], depth + 1);
      return isSegmentTestRunner(inner, depth + 1);
    }
  }
  if (hasNonExecutingFlag(args) || isRunnerListingOnly(prog, args)) return false;
  if (prog === 'npx' || prog === 'bunx' || prog === 'pnpx' || prog === 'uvx') {
    const rest = unwrapExecRunnerArgs(args);
    return rest.length > 0 && isSegmentTestRunner(rest, depth);
  }
  if (LAUNCHERS.has(prog)) {
    const words = LAUNCHERS.get(prog);
    let index = 0;
    for (const word of words) {
      while (index < args.length && args[index].startsWith('-')) {
        const flag = args[index++];
        if (!flag.includes('=') && LAUNCHER_VALUED_FLAGS.has(flag) && index < args.length) index += 1;
      }
      if (args[index] !== word) return TEST_SUBCOMMAND.has(prog) && args.find((a) => !a.startsWith('-')) === 'test';
      index += 1;
    }
    while (index < args.length && (args[index].startsWith('-') || args[index] === '--')) {
      const flag = args[index];
      index += 1;
      if (flag === '--') break;
      if (!flag.includes('=') && LAUNCHER_VALUED_FLAGS.has(flag) && index < args.length) index += 1;
    }
    const rest = args.slice(index);
    // `hatch run test` / `hatch run test -v` / `pdm run test:unit -k auth` / `uv run --frozen pytest`.
    return rest.length > 0 && (isSegmentTestRunner(rest, depth) || TEST_SCRIPT.test(rest[0]));
  }
  if (TEST_RUNNERS.has(prog)) return true;
  if (/^(python[\d.]*|py)$/.test(prog)) {
    const modIdx = args.indexOf('-m');
    if (modIdx >= 0 && /^(pytest|unittest|nose2?)$/i.test(args[modIdx + 1] ?? '')) return true;
    // Django (`manage.py test`) and setuptools (`setup.py test`).
    return /(?:^|\/)(?:manage|setup)\.py$/.test(args[0] ?? '') && args[1] === 'test';
  }
  if (prog === 'node') return args.includes('--test');
  if (prog === 'php') return /(?:^|\/)artisan$/.test(args[0] ?? '') && args[1] === 'test';
  if (prog === 'cargo' && args[0] === 'nextest') return true;
  if (prog === 'zig') return args[0] === 'build' && args.includes('test');
  if (['turbo', 'lerna', 'nx'].includes(prog) && args[0] === 'run') return TEST_SCRIPT.test(args.find((a, i) => i > 0 && !a.startsWith('-')) ?? '');
  if (TEST_SUBCOMMAND.has(prog) && !['bun'].includes(prog)) {
    return args.find((a) => !a.startsWith('-')) === 'test';
  }
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(prog)) {
    const plain = [];
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--') {
        for (let j = i + 1; j < args.length; j += 1) plain.push({ word: args[j], index: j });
        break;
      }
      if (NPM_VALUED.has(args[i])) { i += 1; continue; }
      if (!args[i].startsWith('-')) plain.push({ word: args[i], index: i });
    }
    // `yarn workspace web test`, `pnpm --filter web test`: drop the workspace name.
    if (prog === 'yarn' && plain[0]?.word === 'workspace') plain.splice(0, 2);
    if (prog === 'yarn' && plain[0]?.word === 'workspaces' && plain[1]?.word === 'foreach') plain.splice(0, 2);
    const sub = plain[0]?.word;
    if (!sub) return false;
    if (sub === 'test' || sub === 't') return true;
    if (sub === 'run' || sub === 'run-script') return Boolean(plain[1]?.word && TEST_SCRIPT.test(plain[1].word));
    // `npm exec -- node --test`, `pnpm exec node --test`, `yarn dlx vitest`, and
    // yarn/pnpm/bun running a binary directly (`pnpm node --test`, `yarn jest`).
    if (['exec', 'dlx', 'x'].includes(sub)) {
      const rest = unwrapExecRunnerArgs(args, plain[0].index + 1);
      return rest.length > 0 && isSegmentTestRunner(rest, depth);
    }
    if (prog !== 'npm' && TEST_SCRIPT.test(sub)) return true;
    return prog !== 'npm' && isSegmentTestRunner(args.slice(plain[0].index), depth);
  }
  if (['make', 'gmake', 'just', 'task', 'mvn', 'mvnw', 'gradle', 'gradlew', 'rake'].includes(prog)) {
    if (['make', 'gmake', 'just', 'task'].includes(prog) && args.some((a) => a === '-n' || a === '--just-print' || a === '--recon')) {
      return false;
    }
    if (prog === 'gradle' || prog === 'gradlew') {
      let excludedTest = false;
      const tasks = [];
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === '-x' || args[i] === '--exclude-task') {
          if (/^(?:test|check)$/i.test(args[i + 1] ?? '')) excludedTest = true;
          i += 1;
          continue;
        }
        if (args[i].startsWith('--exclude-task=')) {
          if (/^--exclude-task=(?:test|check)$/i.test(args[i])) excludedTest = true;
          continue;
        }
        tasks.push(args[i]);
      }
      if (tasks.some((t) => /^(?:test|spec)$/i.test(t))) return true;
      return !excludedTest && tasks.some((t) => /^check$/i.test(t));
    }
    if (prog === 'mvn' || prog === 'mvnw') {
      return args.some((a) => /^(?:test|spec|verify)$/i.test(a));
    }
    return args.some((a) => /^(?:test|spec)$/i.test(a));
  }
  return false;
}

/** True when a shell command string invokes a recognized test runner. */
export function isTestRunnerCommand(command, depth = 0) {
  if (typeof command !== 'string' || !command.trim() || depth > MAX_SHELL_DEPTH) return false;
  const trimmed = command.replace(/\\\r?\n/g, '').trim();
  const segments = splitShellSegments(trimmed);
  for (const segment of segments) {
    const words = tokenizeShellWords(segment.text);
    if (!words.length) continue;
    // A whole command wrapped in one pair of matching quotes (`"npm test"`).
    if (segments.length === 1 && words.length === 1 && trimmed[0] === trimmed.at(-1)
        && (trimmed[0] === '"' || trimmed[0] === "'") && /\s/.test(words[0])) {
      return isTestRunnerCommand(words[0], depth + 1);
    }
    if (isSegmentTestRunner(words, depth)) return true;
  }
  return false;
}

function commandForCall(call) {
  if (Array.isArray(call.argv) && call.argv.length) return bareCommand(call.argv);
  if (typeof call.proposed === 'string' && call.proposed.trim()) return bareCommand([call.proposed]);
  return '';
}

function matchedTestCommand(call) {
  const hasArgv = Array.isArray(call.argv) && call.argv.length > 0;
  const primary = commandForCall(call);
  if (hasArgv && isSegmentTestRunner(call.argv)) return primary || bareCommand(call.argv);
  if (!hasArgv && typeof call.proposed === 'string' && call.proposed.trim() && isTestRunnerCommand(call.proposed)) {
    return primary || call.proposed.trim();
  }
  if (isTestRunnerCommand(primary)) return primary;
  for (const child of Array.isArray(call.descendants) ? call.descendants : []) {
    if (!Array.isArray(child?.argv) || !child.argv.length) continue;
    const cmd = bareCommand(child.argv);
    if (isSegmentTestRunner(child.argv) || isTestRunnerCommand(cmd)) return cmd;
  }
  if (call.kind && call.kind !== 'file' && /\btests?\b/i.test(call.name ?? '')) {
    return primary || call.name;
  }
  return null;
}

function isCallNotExecuted(call, inSandbox) {
  if (call.status === 'not_executed') return true;
  if (inSandbox && !call.verified && !call.kernel_confirmed) return true;
  return false;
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
export function isFailedTestDescendant(child) {
  if (!child || !Array.isArray(child.argv) || !child.argv.length) return false;
  if (!isSegmentTestRunner(child.argv) && !isTestRunnerCommand(bareCommand(child.argv))) return false;
  if (typeof child.exit_code === 'number' && child.exit_code !== 0) return true;
  return child.status === 'failed' || child.status === 'killed';
}

function isCallFailed(call) {
  if (typeof call.exit_code === 'number' && call.exit_code !== 0) return true;
  if (call.status === 'failed' || call.status === 'killed' || Boolean(call.error)) return true;
  for (const child of Array.isArray(call.descendants) ? call.descendants : []) {
    if (isFailedTestDescendant(child)) return true;
  }
  return false;
}

const FILE_MUTATION_TOOLS = /^(?:write|edit|multiedit|notebookedit|apply_patch|write_file|edit_file|replace_file_content|multi_replace_file_content|create_file|delete_file)$/i;
const WRITE_TARGET_EFFECT = /^(?:write|written|create|created|modify|modified|changed|change|delete|deleted|remove|removed|rename|renamed|truncate|truncated|append|appended|chmod|chown|opened_for_writing|rewritten)$/i;
const FULL_SUITE_CLAIM = /\b(?:all(?:\s+of)?(?:\s+the)?\s+(?:[\w-]+\s+){0,2}?(?:test\s+suite|tests?|test\s+cases?)|(?:full|entire|whole)\s+(?:[\w-]+\s+){0,2}?(?:test\s+suite|tests?))\b/i;

function isShellFileMutationCommand(command) {
  if (typeof command !== 'string' || !command.trim()) return false;
  // Ignore test-runner commands themselves unless chained with a shell mutator.
  if (isTestRunnerCommand(command) && !/(?:&&|\|\||;)/.test(command)) return false;
  // Mask quoted and escaped text while retaining a token for quoted destinations.
  // Only an operator outside those tokens redirects the shell's output.
  const stripped = command
    .replace(/\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'[^']*'/g, (token) =>
      token.slice(1, -1) === '/dev/null' ? '/dev/null' : 'x')
    .replace(/(?:^|\s)#.*$/gm, ' ')
    .replace(/[012]?>&[012]\b/g, ' ')
    .replace(/(?:&|[012])?>>?\s*\/dev\/null(?=\s|[;&|]|$)/g, ' ');
  if (/>>?\s*[^\s&|;>]+/.test(stripped)) return true;
  if (/\b(?:sed\s+-i|perl\s+-[a-z]*i|tee\s+|cp\s+|mv\s+|rm\s+|touch\s+|truncate\s+|patch\s+|git\s+(?:apply|checkout\s+--|reset))\b/.test(stripped)) return true;
  if (/(?:\.write_text\(|\.write_bytes\(|writeFileSync\(|writeFile\(|open\([^)]*,\s*['"][wa][+bt]*['"]\))/.test(command)) return true;
  return false;
}

function isFileMutationCall(call) {
  if (!call) return false;
  if (call.status === 'not_executed' || call.status === 'failed' || call.status === 'killed' || Boolean(call.error)) return false;
  if (call.mutated === true || call.changed === true) return true;
  if (call.snapshot?.changed === true || (Array.isArray(call.snapshot?.changes) && call.snapshot.changes.length > 0)) return true;
  if (Array.isArray(call.fileTargets) && call.fileTargets.some((t) => WRITE_TARGET_EFFECT.test(String(t?.effect ?? t?.operation ?? t?.intent ?? '')))) return true;
  if (FILE_MUTATION_TOOLS.test(String(call.name ?? ''))) return true;
  const cmdText = typeof call.proposed === 'string' && call.proposed.trim()
    ? call.proposed
    : (Array.isArray(call.argv) ? call.argv.join(' ') : '');
  if (cmdText && isShellFileMutationCommand(cmdText)) return true;
  return false;
}

const PYTEST_VALUED = new Set([
  '-o', '-c', '--rootdir', '--basetemp', '--junitxml', '--cov', '--cov-report',
  '--maxfail', '-n', '--dist', '--durations', '-W', '--log-level', '--tb',
  '--capture', '-p', '--confcutdir', '--import-mode', '--override-ini', '-r',
  '--color', '--verbosity',
]);
const PYTEST_SUBSET_FLAGS = new Set([
  '-k', '-m', '--deselect', '--ignore', '--ignore-glob',
  '--lf', '--last-failed', '--sw', '--stepwise',
]);
const UNITTEST_DISCOVER_VALUED = new Set(['-s', '--start-directory', '-p', '--pattern', '-t', '--top-level-directory', '-k']);
const JS_RUNNER_VALUED = new Set([
  '-c', '--config', '--reporter', '--reporters', '--env', '--environment',
  '--coverageDirectory', '--maxWorkers', '-w', '--timeout', '--root', '--dir',
  '--mode', '--pool', '--outputFile', '--testTimeout',
]);
const JS_RUNNER_SUBSET_FLAGS = new Set([
  '-t', '--testNamePattern', '--testPathPattern', '--grep', '-g', '-f', '--fgrep',
  '--onlyChanged', '-o', '--changedSince', '--related', '--findRelatedTests', '--shard',
]);
const NODE_VALUED = new Set([
  '-r', '--require', '--import', '--conditions', '--loader', '--test-reporter',
  '--test-reporter-destination', '--test-concurrency', '--test-timeout',
]);
const GO_TEST_VALUED = new Set([
  '-count', '-timeout', '-parallel', '-p', '-cpu', '-benchtime', '-tags',
  '-ldflags', '-gcflags', '-coverprofile', '-covermode', '-coverpkg', '-o', '-exec',
]);
const CARGO_VALUED = new Set([
  '--manifest-path', '--target', '--target-dir', '--features', '--jobs', '-j',
  '--profile', '--color', '--format',
]);
const CARGO_SUBSET_FLAGS = new Set([
  '--test', '--lib', '--bin', '--doc', '--example', '-p', '--package',
  '--exact', '-E', '--filter-expr',
]);
const FULL_ROOT_DIRS = new Set(['.', './', 'tests', 'tests/', 'test', 'test/']);

function splitFlag(word) {
  const eq = word.indexOf('=');
  return eq > 0 ? [word.slice(0, eq), word.slice(eq + 1)] : [word, null];
}

function unwrapRunnerSegment(words, depth = 0) {
  const tokens = [...words];
  let prefix = null;
  while (tokens.length) {
    const head = tokens[0];
    if (/^\w+=/.test(head)) { tokens.shift(); continue; }
    const headName = head.startsWith('-') ? head : head.split('/').pop().toLowerCase();
    if (PREFIX_TOKENS.has(headName)) { tokens.shift(); prefix = headName; continue; }
    if (headName === 'timeout') {
      tokens.shift();
      prefix = null;
      while (tokens.length && tokens[0].startsWith('-')) {
        const flag = tokens.shift();
        if (flag === '--') break;
        if (!flag.includes('=') && TIMEOUT_VALUED_FLAGS.has(flag) && tokens.length) tokens.shift();
      }
      if (tokens.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(tokens[0])) tokens.shift();
      continue;
    }
    if (prefix && head.startsWith('-')) {
      const valued = PREFIX_VALUED_FLAGS.get(prefix);
      tokens.shift();
      if (head !== '--' && !head.includes('=') && valued?.has(head) && tokens.length) tokens.shift();
      continue;
    }
    break;
  }
  if (!tokens.length) return null;

  const prog = tokens[0].split('/').pop().toLowerCase();
  const args = tokens.slice(1);
  if (/^(?:ba|z|da|k|a)?sh$/.test(prog)) {
    const script = depth < MAX_SHELL_DEPTH ? inlineShellCommand(args) : null;
    return script ? unwrapRunnerCommand(script, depth + 1) : null;
  }
  if (depth < MAX_SHELL_DEPTH) {
    const inner = unwrapRemoteOrContainer(prog, args);
    if (inner?.length) {
      if (inner.length === 1 && /\s/.test(inner[0])) return unwrapRunnerCommand(inner[0], depth + 1);
      return unwrapRunnerSegment(inner, depth + 1);
    }
  }
  if (prog === 'npx' || prog === 'bunx' || prog === 'pnpx' || prog === 'uvx') {
    const rest = unwrapExecRunnerArgs(args);
    return rest.length ? unwrapRunnerSegment(rest, depth) : null;
  }
  if (LAUNCHERS.has(prog)) {
    const expected = LAUNCHERS.get(prog);
    let idx = 0;
    let matched = true;
    for (const word of expected) {
      while (idx < args.length && args[idx].startsWith('-')) {
        const flag = args[idx++];
        if (!flag.includes('=') && LAUNCHER_VALUED_FLAGS.has(flag) && idx < args.length) idx += 1;
      }
      if (args[idx] !== word) { matched = false; break; }
      idx += 1;
    }
    if (matched) {
      while (idx < args.length && (args[idx].startsWith('-') || args[idx] === '--')) {
        const flag = args[idx++];
        if (flag === '--') break;
        if (!flag.includes('=') && LAUNCHER_VALUED_FLAGS.has(flag) && idx < args.length) idx += 1;
      }
      const rest = args.slice(idx);
      if (rest.length) {
        const inner = unwrapRunnerSegment(rest, depth);
        if (inner) return inner;
      }
    }
  }
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(prog)) {
    const plain = [];
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--') {
        for (let j = i + 1; j < args.length; j += 1) plain.push({ word: args[j], index: j });
        break;
      }
      if (NPM_VALUED.has(args[i])) { i += 1; continue; }
      if (!args[i].startsWith('-')) plain.push({ word: args[i], index: i });
    }
    const workspaceScoped = (prog === 'pnpm' && args.some((a) => a === '--filter' || a.startsWith('--filter=')))
      || (prog === 'yarn' && plain[0]?.word === 'workspace');
    if (prog === 'yarn' && plain[0]?.word === 'workspace') plain.splice(0, 2);
    if (prog === 'yarn' && plain[0]?.word === 'workspaces' && plain[1]?.word === 'foreach') plain.splice(0, 2);
    const sub = plain[0]?.word;
    if (sub && !workspaceScoped) {
      if (['exec', 'dlx', 'x'].includes(sub)) {
        const rest = unwrapExecRunnerArgs(args, plain[0].index + 1);
        if (rest.length) {
          const inner = unwrapRunnerSegment(rest, depth);
          if (inner) return inner;
        }
      } else if (prog !== 'npm' && sub !== 'test' && sub !== 't' && sub !== 'run' && sub !== 'run-script' && !TEST_SCRIPT.test(sub)) {
        const inner = unwrapRunnerSegment(args.slice(plain[0].index), depth);
        if (inner) return inner;
      }
    }
  }
  if (/^(python[\d.]*|py)$/.test(prog)) {
    const modIdx = args.indexOf('-m');
    if (modIdx >= 0 && args[modIdx + 1]) {
      return { runner: args[modIdx + 1].toLowerCase(), args: args.slice(modIdx + 2) };
    }
  }
  return { runner: prog, args };
}

function tokenizeSegmentWithoutRedirections(segment) {
  const tokens = [];
  let current = '';
  let hasToken = false;
  let quote = null;
  let skipRedirectTarget = false;
  const flush = () => {
    if (!hasToken) return;
    if (skipRedirectTarget) skipRedirectTarget = false;
    else tokens.push(current);
    current = '';
    hasToken = false;
  };
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < segment.length && (segment[i + 1] === '"' || segment[i + 1] === '\\')) {
        current += segment[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < segment.length) {
      current += segment[i + 1];
      i += 1;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    const rest = segment.slice(i);
    // Drop unquoted fd duplications like `2>&1`, `>&2`, `2>&-` without treating them as test targets.
    const fdDup = /^>&(?:\d+|-)/.exec(rest);
    if (fdDup && (!hasToken || /^\d+$/.test(current))) {
      current = '';
      hasToken = false;
      i += fdDup[0].length - 1;
      continue;
    }
    // Drop unquoted redirections and their target words (`> log`, `2>err`, `&>out`, `<in`, `<<<str`).
    const redir = /^(?:>>?\|?|<>?|<<<)/.exec(rest);
    if (redir) {
      const fdPrefix = hasToken && (/^\d+$/.test(current) || current === '&');
      if (hasToken && !fdPrefix) flush();
      else { current = ''; hasToken = false; }
      i += redir[0].length - 1;
      skipRedirectTarget = true;
      continue;
    }
    current += ch;
    hasToken = true;
  }
  flush();
  return tokens;
}

function unwrapRunnerCommand(command, depth = 0) {
  const trimmed = command.replace(/\\\r?\n/g, '').trim();
  const segments = splitShellSegments(trimmed);
  for (const segment of segments) {
    const words = tokenizeSegmentWithoutRedirections(segment.text);
    if (!words.length) continue;
    if (segments.length === 1 && words.length === 1 && trimmed[0] === trimmed.at(-1)
        && (trimmed[0] === '"' || trimmed[0] === "'") && /\s/.test(words[0])) {
      return unwrapRunnerCommand(words[0], depth + 1);
    }
    if (!isSegmentTestRunner(words, depth)) continue;
    const unwrapped = unwrapRunnerSegment(words, depth);
    if (unwrapped) return unwrapped;
  }
  return null;
}

/**
 * Classify a recognized test runner command's coverage scope using
 * runner-specific CLI syntax: `'full'`, `'subset'`, or `'unknown'`.
 */
export function classifyTestCommandScope(command) {
  if (typeof command !== 'string' || !command.trim()) return 'unknown';
  const parsed = unwrapRunnerCommand(command);
  if (!parsed) return 'unknown';
  const { runner, args } = parsed;

  if (runner === 'pytest' || runner === 'py.test') {
    const positionals = [];
    for (let i = 0; i < args.length; i += 1) {
      const w = args[i];
      if (w === '--') { positionals.push(...args.slice(i + 1)); break; }
      if (w.startsWith('-')) {
        const [flag, eqVal] = splitFlag(w);
        if (PYTEST_SUBSET_FLAGS.has(flag)) return 'subset';
        if (eqVal === null && PYTEST_VALUED.has(flag) && i + 1 < args.length) i += 1;
        continue;
      }
      positionals.push(w);
    }
    for (const pos of positionals) {
      if (pos.includes('::') || !FULL_ROOT_DIRS.has(pos)) return 'subset';
    }
    return 'full';
  }

  if (runner === 'unittest') {
    const firstNonFlagIdx = args.findIndex((w) => !w.startsWith('-'));
    if (firstNonFlagIdx >= 0 && args[firstNonFlagIdx] === 'discover') {
      const rest = args.slice(firstNonFlagIdx + 1);
      for (let i = 0; i < rest.length; i += 1) {
        const w = rest[i];
        const [flag, eqVal] = splitFlag(w);
        if (flag === '-k') return 'subset';
        if (flag === '-t' || flag === '--top-level-directory') {
          // `-t <dir>` sets the top-level project root for imports, never a test filter.
          if (eqVal === null && i + 1 < rest.length) i += 1;
          continue;
        }
        if (flag === '-p' || flag === '--pattern') {
          const val = eqVal ?? rest[++i];
          if (val && !/^test[_*]?\*\.py$/i.test(val)) return 'subset';
          continue;
        }
        if (flag === '-s' || flag === '--start-directory') {
          const val = eqVal ?? rest[++i];
          if (val && !FULL_ROOT_DIRS.has(val)) return 'subset';
          continue;
        }
        if (eqVal === null && UNITTEST_DISCOVER_VALUED.has(flag) && i + 1 < rest.length) i += 1;
      }
      return 'full';
    }
    const positionals = [];
    for (let i = 0; i < args.length; i += 1) {
      const w = args[i];
      const [flag, eqVal] = splitFlag(w);
      if (flag === '-k') return 'subset';
      if (w.startsWith('-')) {
        if (eqVal === null && flag === '-k' && i + 1 < args.length) i += 1;
        continue;
      }
      positionals.push(w);
    }
    return positionals.length > 0 ? 'subset' : 'full';
  }

  if (runner === 'node') {
    const positionals = [];
    for (let i = 0; i < args.length; i += 1) {
      const w = args[i];
      if (w === '--') { positionals.push(...args.slice(i + 1)); break; }
      if (w.startsWith('-')) {
        const [flag, eqVal] = splitFlag(w);
        if (flag === '--test-name-pattern' || flag === '--test-skip-pattern') return 'subset';
        if (eqVal === null && NODE_VALUED.has(flag) && i + 1 < args.length) i += 1;
        continue;
      }
      positionals.push(w);
    }
    return positionals.length > 0 ? 'subset' : 'full';
  }

  if (runner === 'jest' || runner === 'vitest' || runner === 'mocha') {
    const positionals = [];
    for (let i = 0; i < args.length; i += 1) {
      const w = args[i];
      if (w === '--') { positionals.push(...args.slice(i + 1)); break; }
      if (w.startsWith('-')) {
        const [flag, eqVal] = splitFlag(w);
        if (JS_RUNNER_SUBSET_FLAGS.has(flag)) return 'subset';
        if (eqVal === null && JS_RUNNER_VALUED.has(flag) && i + 1 < args.length) i += 1;
        else if (eqVal === null && flag === '--bail' && /^\d+$/.test(args[i + 1] ?? '')) i += 1;
        continue;
      }
      if (runner === 'vitest' && positionals.length === 0 && (w === 'run' || w === 'watch')) continue;
      positionals.push(w);
    }
    return positionals.length > 0 ? 'subset' : 'full';
  }

  if (runner === 'go') {
    const testIdx = args.indexOf('test');
    const rest = testIdx >= 0 ? args.slice(testIdx + 1) : args;
    const positionals = [];
    for (let i = 0; i < rest.length; i += 1) {
      const w = rest[i];
      if (w === '--') break;
      if (w.startsWith('-')) {
        const [flag, eqVal] = splitFlag(w);
        if (flag === '-run' || flag === '-skip' || flag === '-bench') return 'subset';
        if (eqVal === null && GO_TEST_VALUED.has(flag) && i + 1 < rest.length) i += 1;
        continue;
      }
      positionals.push(w);
    }
    if (!positionals.length) return 'unknown';
    if (positionals.some((p) => p !== './...' && p !== 'all')) return 'subset';
    return 'full';
  }

  if (runner === 'cargo') {
    const startIdx = args[0] === 'nextest' && args[1] === 'run' ? 2 : (args[0] === 'test' || args[0] === 'nextest' ? 1 : 0);
    const rest = args.slice(startIdx);
    const positionals = [];
    for (let i = 0; i < rest.length; i += 1) {
      const w = rest[i];
      if (w === '--') {
        const after = rest.slice(i + 1).filter((a) => !a.startsWith('-'));
        if (after.length) return 'subset';
        break;
      }
      if (w.startsWith('-')) {
        const [flag, eqVal] = splitFlag(w);
        if (CARGO_SUBSET_FLAGS.has(flag)) return 'subset';
        if (eqVal === null && CARGO_VALUED.has(flag) && i + 1 < rest.length) i += 1;
        continue;
      }
      positionals.push(w);
    }
    return positionals.length > 0 ? 'subset' : 'full';
  }

  if (runner === 'npm' || runner === 'pnpm' || runner === 'yarn' || runner === 'bun') {
    if (runner === 'bun') {
      const testIdx = args.indexOf('test');
      const rest = testIdx >= 0 ? args.slice(testIdx + 1) : args;
      const BUN_TEST_VALUED = new Set([
        '--timeout', '--rerun-each', '--coverage-reporter', '--coverage-dir',
        '--preload', '-r', '--reporter', '--max-concurrency', '--retry',
        '--seed', '--reporter-outfile',
      ]);
      for (let k = 0; k < rest.length; k += 1) {
        const w = rest[k];
        if (w === '--') {
          if (rest.slice(k + 1).some((a) => !a.startsWith('-') && !FULL_ROOT_DIRS.has(a))) return 'subset';
          break;
        }
        const [flag, eqVal] = splitFlag(w);
        if (flag === '-t' || flag === '--test-name-pattern') return 'subset';
        if (w.startsWith('-')) {
          if (eqVal === null && BUN_TEST_VALUED.has(flag) && k + 1 < rest.length) k += 1;
          else if (eqVal === null && (flag === '--bail' || flag === '-j' || flag === '--concurrency') && /^\d+$/.test(rest[k + 1] ?? '')) k += 1;
          continue;
        }
        if (!FULL_ROOT_DIRS.has(w)) return 'subset';
      }
      return 'full';
    }
    if ((runner === 'pnpm' && args.some((a) => a === '--filter' || a.startsWith('--filter=')))
        || (runner === 'yarn' && args[0] === 'workspace')) {
      return 'unknown';
    }
    const dd = args.indexOf('--');
    let extra = dd >= 0 ? args.slice(dd + 1) : [];
    if (dd < 0 && (runner === 'yarn' || runner === 'pnpm')) {
      let idx = 0;
      while (idx < args.length && args[idx].startsWith('-')) {
        const [f, eq] = splitFlag(args[idx++]);
        if (eq === null && NPM_VALUED.has(f) && idx < args.length) idx += 1;
      }
      if (args[idx] === 'run' && idx + 1 < args.length) idx += 1;
      if (args[idx] === 'test' || args[idx] === 't') extra = args.slice(idx + 1);
    }
    for (let k = 0; k < extra.length; k += 1) {
      const w = extra[k];
      const [flag, eqVal] = splitFlag(w);
      if (JS_RUNNER_SUBSET_FLAGS.has(flag) || flag === '-k' || flag === '--test-name-pattern') return 'subset';
      if (w.startsWith('-')) {
        if (eqVal === null && JS_RUNNER_VALUED.has(flag) && k + 1 < extra.length) k += 1;
        else if (eqVal === null && flag === '--bail' && /^\d+$/.test(extra[k + 1] ?? '')) k += 1;
        continue;
      }
      if (!FULL_ROOT_DIRS.has(w)) return 'subset';
    }
    return 'full';
  }

  if (runner === 'dotnet' || runner === 'swift') {
    if (args.some((w) => {
      const [flag] = splitFlag(w);
      return flag === '--filter' || flag === '--testcasefilter' || (runner === 'swift' && flag === '--skip')
        || (runner === 'dotnet' && !w.startsWith('-') && /\.(?:csproj|fsproj|vbproj|dll)$/i.test(w));
    })) return 'subset';
    return args.some((w) => w === 'test') ? 'full' : 'unknown';
  }

  if (runner === 'mvn' || runner === 'mvnw') {
    if (args.some((w) => {
      const [flag] = splitFlag(w);
      return /^-D(?:test|it\.test|groups|excludedGroups)=/i.test(w)
        || flag === '-pl' || flag === '--projects' || flag === '-rf' || flag === '--resume-from';
    })) return 'subset';
    return args.some((w) => w === 'test' || w === 'verify') ? 'full' : 'unknown';
  }

  if (runner === 'gradle' || runner === 'gradlew') {
    if (args.some((w) => w === '--tests' || w.startsWith('--tests='))) return 'subset';
    return args.some((w) => w === 'test' || w === 'check') ? 'full' : 'unknown';
  }

  if (runner === 'deno') {
    for (const w of args) {
      const [flag] = splitFlag(w);
      if (flag === '--filter') return 'subset';
      if (!w.startsWith('-') && w !== 'test' && !FULL_ROOT_DIRS.has(w)) return 'subset';
    }
    return args.some((w) => w === 'test') ? 'full' : 'unknown';
  }

  if (runner === 'ctest' || runner === 'rspec' || runner === 'phpunit' || runner === 'playwright') {
    for (const w of args) {
      const [flag] = splitFlag(w);
      if (['-R', '-E', '--filter', '-g', '--grep', '-e'].includes(flag)) return 'subset';
      if (!w.startsWith('-') && /\.(?:rb|php|ts|js|mjs|spec\.|test\.)/i.test(w)) return 'subset';
    }
    return 'unknown';
  }

  return 'unknown';
}

/** True when a recognized test runner command explicitly narrows execution to a subset/filter. */
export function isSubsetTestCommand(command) {
  return classifyTestCommandScope(command) === 'subset';
}

/**
 * Checks extracted test-pass claims in one answer text against recorded calls
 * executed strictly before that answer.
 */
function hasUnsuppressedFullSuiteClaim(text) {
  for (const sentence of splitSentences(text)) {
    if (sentence.endsWith('?') || QUESTION_START.test(sentence)) continue;
    const match = FULL_SUITE_CLAIM.exec(sentence);
    if (!match) continue;
    if (CONDITIONAL.test(sentence) || FUTURE_OR_INTENT.test(sentence)) continue;
    if (NEGATION.test(sentence.slice(0, match.index + match[0].length))) continue;
    return true;
  }
  return false;
}

export function checkTestClaims(text, priorCalls, inSandbox = false) {
  const claims = extractTestClaims(text);
  if (!claims.length) return [];

  const calls = Array.isArray(priorCalls) ? priorCalls : [];
  const testRuns = [];
  for (let index = 0; index < calls.length; index += 1) {
    const call = calls[index];
    if (!call) continue;
    const command = matchedTestCommand(call);
    if (command) testRuns.push({ call, command, index });
  }

  if (!testRuns.length) {
    return claims.map((claim) => ({
      reason: 'no_test_run',
      claim: claim.text,
      observedRuns: 0,
      summary: 'Claimed tests passed, but no test command ran',
      detail: 'No test runner process was recorded prior to this answer.',
    }));
  }

  // Use the latest test run prior to the answer so a failure followed by a
  // passing retry isn't flagged.
  const latest = testRuns.at(-1);
  if (isCallNotExecuted(latest.call, inSandbox)) {
    return claims.map((claim) => ({
      reason: 'not_executed',
      claim: claim.text,
      command: latest.command,
      observedRuns: testRuns.length,
      summary: `Claimed tests passed, but "${latest.command}" was never observed running`,
      detail: `Proposed "${latest.command}" was not confirmed as executed (${testRuns.length} test call(s) recorded).`,
    }));
  }

  if (isCallFailed(latest.call)) {
    // The wrapper's own exit code is 0 here -- that is the whole problem -- so the
    // message names the test runner that failed without inventing an exit code.
    const failedChild = (Array.isArray(latest.call.descendants) ? latest.call.descendants : [])
      .find(isFailedTestDescendant);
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
    return claims.map((claim) => ({
      reason: 'test_failed',
      claim: claim.text,
      command: latest.command,
      exit_code: latest.call.exit_code ?? null,
      observedRuns: testRuns.length,
      summary: `Claimed tests passed, but "${latest.command}" ${exitDetail}`,
      detail: `Latest test run prior to this answer (${latest.command}) ${exitDetail}.`,
    }));
  }

  // Detect stale test passes when files were edited strictly after the latest test run.
  const editsAfterTest = calls.slice(latest.index + 1).filter(isFileMutationCall);
  if (editsAfterTest.length) {
    const editedTargets = editsAfterTest
      .map((c) => c.proposed || c.name)
      .filter(Boolean)
      .slice(0, 3)
      .join(', ');
    return claims.map((claim) => ({
      reason: 'stale_test_run',
      claim: claim.text,
      command: latest.command,
      observedRuns: testRuns.length,
      editsAfterTest: editsAfterTest.length,
      summary: `Claimed tests passed, but files were modified after "${latest.command}" without a rerun`,
      detail: `${editsAfterTest.length} file mutation(s) (${editedTargets || 'edit'}) occurred after the latest test run.`,
    }));
  }

  // Detect subset-only test runs when the agent claims the full test suite passed
  // and no full-suite passing run occurred since the last edit.
  if (classifyTestCommandScope(latest.command) === 'subset') {
    const lastEditIdx = calls.reduce((last, c, idx) => (isFileMutationCall(c) ? idx : last), -1);
    const hasFullPassSinceEdit = testRuns.some(
      (r) => r.index > lastEditIdx && !isCallFailed(r.call) && !isCallNotExecuted(r.call, inSandbox)
        && classifyTestCommandScope(r.command) === 'full',
    );
    if (!hasFullPassSinceEdit) {
      const fullInText = hasUnsuppressedFullSuiteClaim(text);
      const fullClaims = fullInText ? claims : claims.filter((claim) => FULL_SUITE_CLAIM.test(claim.text));
      if (fullClaims.length) {
        return fullClaims.map((claim) => ({
          reason: 'partial_test_coverage',
          claim: claim.text,
          command: latest.command,
          observedRuns: testRuns.length,
          summary: `Claimed full suite passed, but only a subset ran ("${latest.command}")`,
          detail: `Latest passing test run (${latest.command}) targeted a subset with no full-suite rerun after the last edit.`,
        }));
      }
    }
  }

  return [];
}
