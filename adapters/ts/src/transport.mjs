/**
 * The host-side contract each sandbox provider implements: a port of
 * adapters/python/raytrace_adapters/transport.py. Commands run on the VM,
 * outside the gVisor container the agent works in.
 *
 * A transport is any object with:
 *   provider: string, sandboxId: string,
 *   runHost(command, { asRoot = true, timeout = 180 }) → Promise<HostCommandResult>  (timeout in seconds)
 *   readBytes(path) → Promise<Buffer>
 *   writeBytes(path, data) → Promise<void>
 */

/** The outcome of a host command, in the Python field names. */
export function hostCommandResult({ exit_code, stdout = '', stderr = '' }) {
  return Object.freeze({ exit_code, stdout, stderr });
}

/** Raised when the sandbox cannot give the isolation an `L2` label promises. */
export class UnsupportedRuntimeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnsupportedRuntimeError';
  }
}
