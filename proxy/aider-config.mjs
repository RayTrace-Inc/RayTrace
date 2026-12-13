import { selectModel } from './providers.mjs';

export const TOKEN_ENV = 'RAYTRACE_API_TOKEN';

// Keys Aider must not see. The proxy swaps the local token for the upstream
// key. aiderArgs() strips --openai-api-base, --openai-api-key, --env-file,
// --api-key and --set-env to close the most direct bypass paths. Note that
// Aider also loads .env files from the home directory, repo root and working
// directory on its own; those are not filtered here and may still expose keys
// present in the sandbox environment.
export const HIDDEN_FROM_AIDER = [
  'OPENROUTER_API_KEY',
  'RAYTRACE_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'DEEPSEEK_API_KEY',
];

/** The environment Aider runs with: provider keys stripped, proxy endpoint set. */
export function aiderEnv(env, token, port = '8797') {
  const out = { ...env };
  for (const name of HIDDEN_FROM_AIDER) delete out[name];
  // Aider reads OPENAI_API_BASE and OPENAI_API_KEY for custom base URL.
  out.OPENAI_API_BASE = `http://127.0.0.1:${port}/v1`;
  out.OPENAI_API_KEY = token ?? '';
  out[TOKEN_ENV] = token ?? '';
  return out;
}

/** Builds CLI arguments for `aider`: injects --openai-api-base, --model, and no-auto-commit. */
export function aiderArgs(config, args = [], port = '8797') {
  if (config.mode !== 'openrouter') return args;
  const proxyModel = (model) => `openai/${selectModel(config, model)}`;

  const forwarded = [];
  let hasModel = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') { forwarded.push(...args.slice(i)); break; }
    if (arg === '-m' || arg === '--message' || arg === '--msg') {
      forwarded.push(arg);
      if (i + 1 < args.length) forwarded.push(args[++i]);
    } else if (arg === '--model') {
      hasModel = true;
      forwarded.push(arg, proxyModel(args[++i]));
    } else if (arg.startsWith('--model=')) {
      hasModel = true;
      forwarded.push('--model', proxyModel(arg.slice('--model='.length)));
    } else if (arg === '--openai-api-base' || arg === '--openai-api-key' ||
               arg === '--env-file' || arg === '--api-key' || arg === '--set-env') {
      i += 1; // Skip: RayTrace controls the proxy endpoint, token and env.
    } else if (arg.startsWith('--openai-api-base=') || arg.startsWith('--openai-api-key=') ||
               arg.startsWith('--env-file=') || arg.startsWith('--api-key=') || arg.startsWith('--set-env=')) {
      // Skip bypass override.
    } else {
      forwarded.push(arg);
    }
  }
  return [
    '--openai-api-base', `http://127.0.0.1:${port}/v1`,
    ...(hasModel ? [] : ['--model', proxyModel(config.defaultModel)]),
    ...forwarded,
  ];
}
