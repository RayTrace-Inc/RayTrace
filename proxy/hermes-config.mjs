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
];

/** The environment Hermes runs with: provider keys stripped, local proxy endpoint configured. */
export function hermesEnv(env, token, port = '8797') {
  const out = { ...env };
  for (const name of HIDDEN_FROM_HERMES) delete out[name];
  out.OPENAI_BASE_URL = `http://127.0.0.1:${port}/v1`;
  out.OPENAI_API_KEY = token ?? '';
  out[TOKEN_ENV] = token ?? '';
  out.HERMES_INFERENCE_PROVIDER = 'custom';
  return out;
}

/** Builds CLI arguments for `hermes` pointed at RayTrace's local proxy. */
export function hermesArgs(config, args = [], port = '8797') {
  if (config.mode !== 'openrouter') return args;
  const subcommand = args.length > 0 && !args[0].startsWith('-') ? args[0] : 'chat';
  const rest = subcommand === args[0] ? args.slice(1) : args;
  const forwarded = [];
  let hasModel = false;
  let hasProvider = false;
  let hasBaseUrl = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--') { forwarded.push(...rest.slice(i)); break; }
    if (arg === '-m' || arg === '--model') {
      hasModel = true;
      forwarded.push(arg, selectModel(config, rest[++i]));
    } else if (arg.startsWith('--model=') || arg.startsWith('-m=')) {
      hasModel = true;
      forwarded.push('--model', selectModel(config, arg.slice(arg.indexOf('=') + 1)));
    } else if (arg === '--provider' || arg.startsWith('--provider=')) {
      hasProvider = true;
      forwarded.push(arg);
    } else if (arg === '--base-url' || arg.startsWith('--base-url=')) {
      hasBaseUrl = true;
      forwarded.push(arg);
    } else {
      forwarded.push(arg);
    }
  }
  return [
    subcommand,
    ...(hasProvider ? [] : ['--provider', 'custom']),
    ...(hasBaseUrl ? [] : ['--base-url', `http://127.0.0.1:${port}/v1`]),
    ...(hasModel ? [] : ['-m', config.defaultModel]),
    ...forwarded,
  ];
}
