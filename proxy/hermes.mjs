import { providerConfig } from './providers.mjs';
import { readToken } from './local-token.mjs';

const config = providerConfig();
const port = process.env.RAYTACE_PORT || '8797';

/**
 * Hermes Agent, pointed at RayTrace's proxy so every model call is recorded.
 * Hermes supports OpenRouter with custom base URL via OPENROUTER_BASE_URL.
 * We configure it to use RayTrace's proxy as the OpenRouter endpoint.
 */
const env = {
  ...process.env,
  // Use RayTrace's token as the OpenRouter API key
  OPENROUTER_API_KEY: readToken() ?? '',
  // Point OpenRouter to RayTrace's proxy
  OPENROUTER_BASE_URL: `http://127.0.0.1:${port}`,
  // Use the default model from RayTrace's config
};

const child = spawn('hermes', ['chat', '--provider', 'openrouter'], { stdio: 'inherit', env });
child.on('error', (error) => { console.error(`Could not launch Hermes: ${error.message}`); process.exitCode = 1; });
child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exitCode = code ?? 1; });