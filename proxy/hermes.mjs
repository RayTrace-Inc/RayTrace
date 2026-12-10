import { loadEnvFile } from 'node:process';
import { spawn } from 'node:child_process';
import { providerConfig } from './providers.mjs';
import { hermesArgs, hermesEnv } from './hermes-config.mjs';
import { readToken } from './local-token.mjs';

try { loadEnvFile(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
const config = providerConfig();
const port = process.env.RAYTACE_PORT || '8797';

// Hermes itself, pointed at RayTrace's proxy so every model call is recorded.
const child = spawn('hermes', hermesArgs(config, process.argv.slice(2), port), {
  stdio: 'inherit',
  env: hermesEnv(process.env, readToken(), port),
});
child.on('error', (error) => { console.error(`Could not launch Hermes Agent: ${error.message}`); process.exitCode = 1; });
child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exitCode = code ?? 1; });
