import { loadEnvFile } from 'node:process';
import { spawn } from 'node:child_process';
import { providerConfig } from './providers.mjs';
import { aiderArgs, aiderEnv } from './aider-config.mjs';
import { readToken } from './local-token.mjs';

try { loadEnvFile(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
const config = providerConfig();
const port = process.env.RAYTACE_PORT || '8797';

// Aider itself, pointed at RayTrace's proxy so every model call is recorded.
const child = spawn('aider', aiderArgs(config, process.argv.slice(2)), {
  stdio: 'inherit',
  env: aiderEnv(process.env, { token: readToken(), port }),
});
child.on('error', (error) => { console.error(`Could not launch Aider: ${error.message}`); process.exitCode = 1; });
child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exitCode = code ?? 1; });
