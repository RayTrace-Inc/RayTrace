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
  // Point OpenRouter to RayTrace's proxy
  // User must set OPENROUTER_API_KEY in ~/.raytrace/config.env with a real OpenRouter API key
  OPENROUTER_BASE_URL: `http://127.0.0.1:${port}`,
  // Tell the proxy to use OpenRouter mode
  RAYTACE_PROVIDER: 'openrouter',
};

const child = spawn('hermes', ['chat', '--provider', 'openrouter'], { stdio: 'inherit', env });
child.on('error', (error) => { console.error(`Could not launch Hermes: ${error.message}`); process.exitCode = 1; });
child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exitCode = code ?? 1; });