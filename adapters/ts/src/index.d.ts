// Types for @raytrace-cli/adapters. Field names follow the Python EvidenceBundle schema.

export interface HostCommandResult { readonly exit_code: number; readonly stdout: string; readonly stderr: string; }

/** What a sandbox provider implements. Commands run on the VM, outside the agent's gVisor container. */
export interface SandboxTransport {
  provider: string;
  sandboxId: string;
  /** `timeout` is in seconds. */
  runHost(command: string, options?: { asRoot?: boolean; timeout?: number }): Promise<HostCommandResult>;
  readBytes(path: string): Promise<Buffer>;
  writeBytes(path: string, data: Uint8Array): Promise<void>;
}

export function hostCommandResult(result: { exit_code: number; stdout?: string; stderr?: string }): HostCommandResult;

/** Thrown by `start()` when the sandbox cannot give the isolation its assurance level promises. */
export class UnsupportedRuntimeError extends Error {}

export interface ExecResult { call_id: string; command: string; exit_code: number; stdout: string; stderr: string; }
export interface ExecEvent { pid: number; ppid: number | null; call_id: string | null; session_id: string | null; exe: string; argv: string[]; at_ns: string | null; }
export interface ProcessExit { pid: number; process: string | null; exit_code: number | null; signal: string | number | null; at_ns: string | null; }
export interface Fact {
  fact_id: string; kind: string; effect: string | null; path: string | null; host: string | null; ip: string | null;
  port: number | null; guard: string | null; certainty: string | null; process: string | null; command: string | null;
  pid: number | null; call_id: string | null; count: number; raw: Record<string, unknown>;
}
export interface Discrepancy { call_id: string; claimed_exit_code: number; observed_exit_codes: number[]; reason: string; }

export class EvidenceBundle {
  provider: string;
  sandbox_id: string;
  session_id: string;
  container_id: string;
  assurance_level: string;
  collector_healthy: boolean;
  event_counts: Record<string, number>;
  execs: ExecEvent[];
  exits: ProcessExit[];
  facts: Fact[];
  bundle_sha256: string;
  constructor(fields: Partial<Omit<EvidenceBundle, 'execs' | 'exits' | 'facts'>> & { execs?: Partial<ExecEvent>[]; exits?: Partial<ProcessExit>[]; facts?: Partial<Fact>[] });
  canonicalPayload(): Record<string, unknown>;
  computeSha256(): string;
  verifyIntegrity(): boolean;
  exitsForCall(callId: string): number[];
  /** null when the claim matches what the kernel saw. */
  verifyClaim(callId: string, claimedExitCode: number): Discrepancy | null;
  /** The same text as Python's `to_json(indent)`. */
  toJSON(indent?: number): string;
  static fromJSON(text: string | Record<string, unknown>): EvidenceBundle;
}

export function signalNumber(sig: unknown): number | null;
export function observedExitCode(exit: Pick<ProcessExit, 'exit_code' | 'signal'>): number | null;

export function parseRuntimeDb(dbPath: string, meta: {
  provider: string; sandboxId: string; sessionId: string; containerId: string; assuranceLevel?: string; collectorHealthy?: boolean;
}): EvidenceBundle;

export interface RayTraceSandboxOptions {
  workspace?: string;
  watchedPaths?: string[];
  restrictedPaths?: string[];
  stripSudo?: boolean;
  /** uid:gid that `exec` runs as by default ('1000:1000'); null runs as the container's root. */
  agentUser?: string | null;
  sessionId?: string;
  raytraceRepo?: string;
  raytraceBranch?: string;
  assuranceLevel?: string;
}

export class RayTraceSandbox {
  readonly transport: SandboxTransport;
  readonly sessionId: string;
  readonly containerId: string;
  readonly assuranceLevel: string;
  constructor(transport: SandboxTransport, options?: RayTraceSandboxOptions);
  start(): Promise<this>;
  exec(command: string, options?: { callId?: string; cwd?: string; env?: Record<string, string>; user?: string | null; timeout?: number }): Promise<ExecResult>;
  writeWorkspaceFile(relPath: string, content: string | Uint8Array): Promise<void>;
  readWorkspaceFile(relPath: string): Promise<Buffer>;
  gitDiff(): Promise<{ status_lines: string[]; diff: string }>;
  collectorHealthy(): Promise<boolean>;
  collectEvidence(options?: { settleSeconds?: number }): Promise<EvidenceBundle>;
  postEvidence(bundle: EvidenceBundle, ingestUrl: string, token: string, options?: { fetchImpl?: typeof fetch }): Promise<unknown>;
  stop(): Promise<void>;
}

/** Structural type of the e2b (v2) Sandbox the transport needs. */
export interface E2BSandboxLike {
  sandboxId?: string;
  commands: { run(cmd: string, opts: { user: string; timeoutMs: number }): Promise<{ exitCode: number; stdout?: string; stderr?: string }> };
}

export class E2BTransport implements SandboxTransport {
  provider: 'e2b';
  sandboxId: string;
  constructor(sandbox: E2BSandboxLike);
  runHost(command: string, options?: { asRoot?: boolean; timeout?: number }): Promise<HostCommandResult>;
  readBytes(path: string): Promise<Buffer>;
  writeBytes(path: string, data: Uint8Array): Promise<void>;
}

export function wrapE2B(sandbox: E2BSandboxLike, options?: Omit<RayTraceSandboxOptions, 'assuranceLevel'> & { autoStart?: boolean }): Promise<RayTraceSandbox>;
