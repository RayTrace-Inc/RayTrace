// ~/.raytrace/config.env: the same KEY=value settings the proxy has always
// read from .env, kept in one place readable only by the user since it holds
// API keys.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { DEFAULT_PORT, paths } from './paths.mjs';

export function readConfig() {
  if (!existsSync(paths.config)) return {};
  return parseEnv(readFileSync(paths.config, 'utf8'));
}

export function writeConfig(values) {
  const entries = Object.entries(values)
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([key, value]) => [key, String(value)]);
  const lines = entries.map(([key, value]) => `${key}=${quote(value)}`);
  const text = `# RayTrace settings. Restart with \`raytrace stop && raytrace start\` after editing.\n${lines.join('\n')}\n`;
  const parsed = parseEnv(text);
  // Validate before touching the existing settings. dotenv has no general
  // quote-escaping syntax, so some values cannot be represented losslessly.
  for (const [key, value] of entries) {
    if (parsed[key] !== value) throw new Error(`Cannot save setting ${key} without changing its value.`);
  }
  mkdirSync(paths.home, { recursive: true });
  writeFileSync(paths.config, text, { mode: 0o600 });
  chmodSync(paths.config, 0o600); // the mode above only applies when the file is new
}

// Choose a delimiter absent from the value. Backslash does not escape a
// delimiter in parseEnv; double quotes also expand literal backslash-n.
function quote(value) {
  if (!/[\s#"'`]/.test(value)) return value;
  const delimiter = ["'", '`', '"'].find((candidate) => !value.includes(candidate));
  return delimiter ? `${delimiter}${value}${delimiter}` : value;
}

export function portOf(config) {
  const value = String(config.RAYTACE_PORT ?? '').trim();
  if (!value) return DEFAULT_PORT;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`RAYTACE_PORT in ${paths.config} must be a port number from 1 to 65535 (got ${JSON.stringify(config.RAYTACE_PORT)}).`);
  }
  return port;
}

const DEFAULT_BRIDGE_PORT = 8799;

/** Resolves the sandbox bridge port (`config.env` takes precedence over `process.env`). */
export function bridgePortOf(config = {}, env = process.env, { allowZero = false } = {}) {
  const hasConfig = Object.prototype.hasOwnProperty.call(config, 'RAYTRACE_BRIDGE_PORT')
    && String(config.RAYTRACE_BRIDGE_PORT).trim() !== '';
  const raw = hasConfig ? config.RAYTRACE_BRIDGE_PORT : env.RAYTRACE_BRIDGE_PORT;
  const value = String(raw ?? '').trim();
  if (!value) return DEFAULT_BRIDGE_PORT;
  const min = allowZero && !hasConfig ? 0 : 1;
  const port = Number(value);
  if (!Number.isInteger(port) || port < min || port > 65535) {
    const source = hasConfig ? paths.config : 'environment';
    throw new Error(`RAYTRACE_BRIDGE_PORT in ${source} must be a port number from ${min} to 65535 (got ${JSON.stringify(raw)}).`);
  }
  return port;
}

/** The environment the proxy and the Codex launcher run with. */
export function proxyEnv(config = readConfig()) {
  return {
    ...process.env,
    ...config,
    RAYTACE_PORT: String(portOf(config)),
    RAYTRACE_BRIDGE_PORT: String(bridgePortOf(config, process.env, { allowZero: true })),
    RAYTACE_DATA_DIR: paths.home,
    RAYTACE_DASHBOARD_DIR: paths.dashboard,
  };
}
