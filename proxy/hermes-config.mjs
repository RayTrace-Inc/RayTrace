// `raytrace hermes`: Hermes Agent's OpenAI-compatible provider, pointed at
// the RayTrace proxy. Its docs say OPENAI_API_KEY is sent only to the exact
// origin of OPENAI_BASE_URL, so the local API token never leaves this machine
// and the proxy swaps it for the OpenRouter key upstream.
export const HERMES_PROVIDER = 'openai-api';

export function hermesArgs(config, args) {
  const hasModel = args.some((arg) => arg === '-m' || arg === '--model' || arg.startsWith('--model=') || arg.startsWith('-m='));
  return ['chat', '--provider', HERMES_PROVIDER, ...(hasModel ? [] : ['--model', config.defaultModel]), ...args];
}

export function hermesEnv(env, { token, port = '8797' }) {
  return {
    ...env,
    OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
    OPENAI_API_KEY: token ?? '',
  };
}
