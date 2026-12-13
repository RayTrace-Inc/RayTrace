// An in-memory SandboxTransport: records every command and answers from a script of handlers.
import { hostCommandResult } from '../src/transport.mjs';

export class FakeTransport {
  constructor({ provider = 'fake', sandboxId = 'sbx-test', respond = () => null, files = {} } = {}) {
    this.provider = provider;
    this.sandboxId = sandboxId;
    this.respond = respond;
    this.files = new Map(Object.entries(files));
    this.commands = [];
    this.writes = [];
  }

  async runHost(command, { asRoot = true, timeout = 180 } = {}) {
    this.commands.push({ command, asRoot, timeout });
    const answer = this.respond(command);
    if (answer) return hostCommandResult(answer);
    if (command.includes('ISOLATION_FAIL')) return hostCommandResult({ exit_code: 0, stdout: 'ISOLATION_OK\n' });
    return hostCommandResult({ exit_code: 0, stdout: '' });
  }

  async readBytes(path) {
    if (!this.files.has(path)) throw new Error(`no such file: ${path}`);
    return this.files.get(path);
  }

  async writeBytes(path, data) {
    this.writes.push({ path, data: Buffer.from(data) });
    this.files.set(path, Buffer.from(data));
  }
}
