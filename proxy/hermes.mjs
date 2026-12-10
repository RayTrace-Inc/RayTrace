import { loadEnvFile } from 'node:process';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { providerConfig } from './providers.mjs';
import { hermesArgs, hermesEnv, resolveHermesInvocation, writeHermesManagedConfig } from './hermes-config.mjs';
import { dataFolder, readToken } from './local-token.mjs';

try { loadEnvFile(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
const config = providerConfig();
const port = process.env.RAYTACE_PORT || '8797';
const cliArgs = process.argv.slice(2);
const { isChat } = resolveHermesInvocation(cliArgs);

// Only redirect HERMES_HOME to the managed proxy config when running chat;
// auxiliary tasks are pinned to `main` so stored OAuth credentials cannot leak them.
let managedHome = null;
if (isChat) {
  managedHome = join(dataFolder(), 'hermes-home');
  writeHermesManagedConfig(
    managedHome,
    `http://127.0.0.1:${port}/v1`,
    config.mode === 'openrouter' ? config.defaultModel : '',
  );
}

// Hermes itself, pointed at RayTrace's proxy so every model call is recorded.
const child = spawn('hermes', hermesArgs(config, cliArgs, port), {
  stdio: 'inherit',
  env: hermesEnv(process.env, readToken(), port, managedHome),
});
child.on('error', (error) => { console.error(`Could not launch Hermes Agent: ${error.message}`); process.exitCode = 1; });
child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exitCode = code ?? 1; });
