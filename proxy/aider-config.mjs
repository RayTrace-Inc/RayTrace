// `raytrace aider`: Aider's OpenAI-compatible endpoint, pointed at the
// RayTrace proxy. Aider's docs use OPENAI_API_BASE and OPENAI_API_KEY for a
// custom endpoint, and its `openai/` model prefix is stripped before the
// request, so the proxy sees the model alias or ID it knows. The local API
// token never leaves this machine; the proxy swaps it for the OpenRouter key.
// Provider keys from the RayTrace config stay in the proxy's own environment:
// reaching Aider, they would let it call the provider directly and skip
// recording (the proxy launcher copies the whole config into the env).
export const AIDER_PREFIX = 'openai/';

export function aiderArgs(config, args) {
  const hasModel = args.some((arg) => arg === '--model' || arg.startsWith('--model='));
  return [...(hasModel ? [] : ['--model', `${AIDER_PREFIX}${config.defaultModel}`]), ...args];
}

export function aiderEnv(env, { token, port = '8797' }) {
  const { OPENROUTER_API_KEY: _openrouter, TYPESAFE_API_KEY: _typesafe, ...safe } = env;
  return {
    ...safe,
    OPENAI_API_BASE: `http://127.0.0.1:${port}/v1`,
    OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
    OPENAI_API_KEY: token ?? '',
  };
}
