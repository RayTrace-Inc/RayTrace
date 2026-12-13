/**
 * E2B transport for the L2 recorder: a port of adapters/python/raytrace_adapters/e2b.py.
 * Works with an `e2b` (v2) `Sandbox`; this module never imports the e2b package
 * itself, so the evidence code runs without it installed.
 */
import { shlexQuote } from './pyjson.mjs';
import { hostCommandResult } from './transport.mjs';
import { RayTraceSandbox } from './microvm.mjs';

export class E2BTransport {
  /** @param {{ sandboxId?: string, commands: { run: Function } }} sandbox an e2b Sandbox */
  constructor(sandbox) {
    this.sandbox = sandbox;
    this.provider = 'e2b';
    this.sandboxId = String(sandbox?.sandboxId ?? 'unknown');
  }

  async runHost(command, { asRoot = true, timeout = 180 } = {}) {
    const user = asRoot ? 'root' : 'user';
    try {
      const res = await this.sandbox.commands.run(command, { user, timeoutMs: timeout * 1000 });
      return hostCommandResult({ exit_code: Number(res.exitCode), stdout: res.stdout ?? '', stderr: res.stderr ?? '' });
    } catch (err) {
      // e2b throws CommandExitError for a non-zero exit; it carries the result.
      if (err && err.exitCode != null) {
        return hostCommandResult({ exit_code: Number(err.exitCode), stdout: err.stdout ?? '', stderr: err.stderr ?? '' });
      }
      throw err;
    }
  }

  /** Read through a root shell, as recorder state under /var/lib/raytace is root-only. */
  async readBytes(path) {
    const res = await this.runHost(`base64 -w0 ${shlexQuote(path)}`, { asRoot: true, timeout: 60 });
    if (res.exit_code !== 0) throw new Error(`E2B readBytes(${path}) failed: ${res.stderr}`);
    return Buffer.from(res.stdout.trim(), 'base64');
  }

  async writeBytes(path, data) {
    const b64 = Buffer.from(data).toString('base64');
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) || '/' : '.';
    const res = await this.runHost(
      `mkdir -p ${shlexQuote(dir)} && printf '%s' '${b64}' | base64 -d > ${shlexQuote(path)}`,
      { asRoot: true, timeout: 60 },
    );
    if (res.exit_code !== 0) throw new Error(`E2B writeBytes(${path}) failed: ${res.stderr}`);
  }
}

/**
 * Wrap an existing E2B Firecracker sandbox with L2 recording.
 * @param {object} sandbox an e2b Sandbox
 * @param {object} [options] the RayTraceSandbox options, plus autoStart (true)
 */
export async function wrapE2B(sandbox, { autoStart = true, ...options } = {}) {
  const rt = new RayTraceSandbox(new E2BTransport(sandbox), { ...options, assuranceLevel: 'L2' });
  if (autoStart) await rt.start();
  return rt;
}
