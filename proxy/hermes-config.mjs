import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { selectModel } from './providers.mjs';

export const TOKEN_ENV = 'RAYTRACE_API_TOKEN';

// Keys the launcher inherits from RayTrace's own settings that Hermes must not
// see. The proxy swaps the local token for the OpenRouter key upstream, so
// Hermes cannot call providers directly and bypass recording.
export const HIDDEN_FROM_HERMES = [
  'OPENROUTER_API_KEY',
  'RAYTRACE_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'NOUS_API_KEY',
  'DEEPSEEK_API_KEY',
  'ZAI_API_KEY',
  'GLM_API_KEY',
  'KIMI_API_KEY',
  'MOONSHOT_API_KEY',
  'MINIMAX_API_KEY',
  'HF_TOKEN',
  'HUGGINGFACE_HUB_TOKEN',
  'XAI_API_KEY',
];

// Auxiliary tasks in hermes-agent 0.19.0 default to `provider: auto`, which tries
// OpenRouter and Nous Portal before `main`. Pin all tasks defined in
// hermes_cli/config.py (DEFAULT_CONFIG["auxiliary"]) plus tools/vision_tools.py (`video`) to `main`.
export const HERMES_AUXILIARY_TASKS = [
  'vision',
  'web_extract',
  'video',
  'compression',
  'skills_hub',
  'approval',
  'mcp',
  'title_generation',
  'memory_query_rewrite',
  'tts_audio_tags',
  'triage_specifier',
  'kanban_decomposer',
  'profile_describer',
  'goal_judge',
  'curator',
  'monitor',
  'background_review',
  'moa_reference',
  'moa_aggregator',
];

// Top-level flags that consume a following argument token, so we do not mistake
// their value (e.g. `-q "version"` or `-p work`) for a non-chat subcommand.
const VALUE_FLAGS = new Set([
  '-z', '--oneshot', '-m', '--model', '--provider', '--reasoning',
  '-t', '--toolsets', '-r', '--resume', '-s', '--skills', '-p', '--profile',
  '--in', '--usage-file', '--cpu-profile', '-q', '--query', '--query-file',
  '--image', '--format', '--base-url', '--api-key',
]);

/** Renders a Hermes `config.yaml` routing main and every auxiliary task through `baseUrl`. */
export function hermesConfigYaml(baseUrl, model = '') {
  const quotedUrl = JSON.stringify(baseUrl);
  const lines = [
    '# Managed by RayTrace so main and auxiliary model calls route through the local proxy.',
    'providers:',
    '  raytrace:',
    '    name: "RayTrace Proxy"',
    `    base_url: ${quotedUrl}`,
    '    api_mode: chat_completions',
    `    key_env: ${JSON.stringify(TOKEN_ENV)}`,
    'model:',
    '  provider: "custom:raytrace"',
    `  base_url: ${quotedUrl}`,
    '  api_mode: chat_completions',
    ...(model ? [`  default: ${JSON.stringify(model)}`] : []),
    'auxiliary:',
  ];
  for (const task of HERMES_AUXILIARY_TASKS) {
    lines.push(`  ${task}:`, '    provider: "main"', '    model: ""');
  }
  return `${lines.join('\n')}\n`;
}

/** Writes the managed `config.yaml` into an isolated `HERMES_HOME` directory. */
export function writeHermesManagedConfig(homeDir, baseUrl, model = '') {
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  try { chmodSync(homeDir, 0o700); } catch { /* ignore on filesystems without chmod */ }
  const filePath = join(homeDir, 'config.yaml');
  writeFileSync(filePath, hermesConfigYaml(baseUrl, model), { mode: 0o600 });
  try { chmodSync(filePath, 0o600); } catch { /* ignore on filesystems without chmod */ }
  return filePath;
}

/**
 * Inspects Hermes CLI arguments and returns `{ subcommand, isChat, helpOrVersion }`.
 * `chat` (and the bare/flag-only default command) launch chat; everything else (`version`,
 * `auth`, `model`, `config`, etc.) is left untouched.
 */
export function resolveHermesInvocation(args = []) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') return { subcommand: 'chat', isChat: true, rest: args.slice(i) };
    if (arg === '-h' || arg === '--help' || arg === '-V' || arg === '--version') {
      return { subcommand: null, isChat: false, rest: args };
    }
    if (arg.startsWith('-')) {
      const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
      if (!arg.includes('=') && VALUE_FLAGS.has(flag)) i += 1;
      continue;
    }
    return {
      subcommand: arg,
      isChat: arg === 'chat',
      rest: arg === 'chat' ? [...args.slice(0, i), ...args.slice(i + 1)] : args,
    };
  }
  return { subcommand: 'chat', isChat: true, rest: args };
}

/** The environment Hermes runs with: provider keys stripped, local proxy endpoint configured. */
export function hermesEnv(env, token, port = '8797', homeDir = null) {
  const out = { ...env };
  for (const name of HIDDEN_FROM_HERMES) delete out[name];
  out.OPENAI_BASE_URL = `http://127.0.0.1:${port}/v1`;
  out.OPENAI_API_KEY = token ?? '';
  out[TOKEN_ENV] = token ?? '';
  if (homeDir) out.HERMES_HOME = homeDir;
  return out;
}

/** Builds CLI arguments for `hermes`: injects `--provider custom` and `-m` only for `chat` (or default). */
export function hermesArgs(config, args = []) {
  if (config.mode !== 'openrouter') return args;
  const { isChat, rest } = resolveHermesInvocation(args);
  if (!isChat) return args;

  const forwarded = [];
  let hasModel = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--') { forwarded.push(...rest.slice(i)); break; }
    if (arg === '-m' || arg === '--model') {
      hasModel = true;
      forwarded.push(arg, selectModel(config, rest[++i]));
    } else if (arg.startsWith('--model=') || arg.startsWith('-m=')) {
      hasModel = true;
      forwarded.push('--model', selectModel(config, arg.slice(arg.indexOf('=') + 1)));
    } else if (arg === '--provider' || arg === '--base-url') {
      i += 1; // Do not let caller flags bypass RayTrace's proxy endpoint.
    } else if (arg.startsWith('--provider=') || arg.startsWith('--base-url=')) {
      // Skip bypass override.
    } else {
      forwarded.push(arg);
    }
  }
  return [
    'chat',
    '--provider', 'custom:raytrace',
    ...(hasModel ? [] : ['-m', config.defaultModel]),
    ...forwarded,
  ];
}
