/**
 * Evidence data, tamper-evident sealing and claim checks: a port of
 * adapters/python/raytrace_adapters/evidence.py. The seal is computed over the
 * same canonical JSON as the Python `EvidenceBundle`, byte for byte, so a
 * bundle sealed by either adapter verifies in the other.
 */
import { createHash } from 'node:crypto';
import { pyDumps } from './pyjson.mjs';

// Linux signal numbers, as Python's `signal.Signals` names them (aliases included).
const SIGNALS = {
  SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5, SIGABRT: 6, SIGIOT: 6, SIGBUS: 7, SIGFPE: 8,
  SIGKILL: 9, SIGUSR1: 10, SIGSEGV: 11, SIGUSR2: 12, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15, SIGSTKFLT: 16,
  SIGCHLD: 17, SIGCLD: 17, SIGCONT: 18, SIGSTOP: 19, SIGTSTP: 20, SIGTTIN: 21, SIGTTOU: 22, SIGURG: 23,
  SIGXCPU: 24, SIGXFSZ: 25, SIGVTALRM: 26, SIGPROF: 27, SIGWINCH: 28, SIGIO: 29, SIGPOLL: 29, SIGPWR: 30,
  SIGSYS: 31, SIGRTMIN: 34, SIGRTMAX: 64,
};

/** A signal as a number: 9, '9', 'KILL' and 'SIGKILL' are all 9; anything else is null. */
export function signalNumber(sig) {
  if (typeof sig === 'number') return Number.isInteger(sig) && sig > 0 ? sig : null;
  if (typeof sig === 'string' && sig.trim()) {
    const text = sig.trim();
    if (/^\d+$/.test(text)) { const value = Number(text); return value > 0 ? value : null; }
    const name = text.toUpperCase();
    return SIGNALS[name.startsWith('SIG') ? name : `SIG${name}`] ?? null;
  }
  return null;
}

/** The exit status a process showed: its exit code, or 128 + signal when a signal ended it. */
export function observedExitCode(exit) {
  if (exit.exit_code != null) return exit.exit_code;
  const sig = signalNumber(exit.signal);
  return sig != null ? 128 + sig : null;
}

// Field order matches the Python dataclasses; sealing sorts keys anyway, so it
// only matters for readability of `toJSON`.
const execEvent = (e) => ({ pid: e.pid, ppid: e.ppid ?? null, call_id: e.call_id ?? null, session_id: e.session_id ?? null,
  exe: e.exe, argv: [...(e.argv ?? [])], at_ns: e.at_ns ?? null });
const processExit = (x) => ({ pid: x.pid, process: x.process ?? null, exit_code: x.exit_code ?? null, signal: x.signal ?? null, at_ns: x.at_ns ?? null });
const FACT_FIELDS = ['fact_id', 'kind', 'effect', 'path', 'host', 'ip', 'port', 'guard', 'certainty', 'process', 'command', 'pid', 'call_id', 'count'];
const fact = (f) => ({ ...Object.fromEntries(FACT_FIELDS.map((key) => [key, f[key] ?? null])), raw: f.raw ?? {} });

export class EvidenceBundle {
  /**
   * @param {object} fields provider, sandbox_id, session_id, container_id,
   *   assurance_level, collector_healthy, event_counts, execs, exits, facts and,
   *   for a bundle read back from JSON, the bundle_sha256 it was sealed with.
   */
  constructor(fields) {
    this.provider = fields.provider;
    this.sandbox_id = fields.sandbox_id;
    this.session_id = fields.session_id;
    this.container_id = fields.container_id;
    this.assurance_level = fields.assurance_level;
    this.collector_healthy = fields.collector_healthy;
    this.event_counts = { ...(fields.event_counts ?? {}) };
    this.execs = (fields.execs ?? []).map(execEvent);
    this.exits = (fields.exits ?? []).map(processExit);
    this.facts = (fields.facts ?? []).map(fact);
    this.bundle_sha256 = fields.bundle_sha256 || this.computeSha256();
  }

  /** What the seal covers: everything except each fact's `raw` body. */
  canonicalPayload() {
    return {
      provider: this.provider,
      sandbox_id: this.sandbox_id,
      session_id: this.session_id,
      container_id: this.container_id,
      assurance_level: this.assurance_level,
      collector_healthy: this.collector_healthy,
      event_counts: this.event_counts,
      execs: this.execs.map(execEvent),
      exits: this.exits.map(processExit),
      facts: this.facts.map(({ raw, ...rest }) => rest),
    };
  }

  computeSha256() {
    const blob = pyDumps(this.canonicalPayload(), { sortKeys: true, separators: [',', ':'] });
    return createHash('sha256').update(blob, 'utf8').digest('hex');
  }

  verifyIntegrity() {
    return this.bundle_sha256 === this.computeSha256();
  }

  /** Every observed exit status for the processes exec'd under `callId`. */
  exitsForCall(callId) {
    const pids = new Set(this.execs.filter((e) => e.call_id === callId).map((e) => e.pid));
    return this.exits.filter((x) => pids.has(x.pid)).map(observedExitCode).filter((code) => code != null);
  }

  /** Compare an agent's claimed exit code with what the kernel saw; null when they agree. */
  verifyClaim(callId, claimedExitCode) {
    const observed = this.exitsForCall(callId);
    const list = `[${observed.join(', ')}]`;
    const discrepancy = (reason) => ({ call_id: callId, claimed_exit_code: claimedExitCode, observed_exit_codes: observed, reason });
    if (!observed.length) return discrepancy('no kernel process exits recorded for call_id');
    if (claimedExitCode === 0 && observed.some((code) => code !== 0)) {
      return discrepancy(`agent claimed exit 0, kernel observed non-zero exit(s): ${list}`);
    }
    if (!observed.includes(claimedExitCode)) return discrepancy(`agent claimed exit ${claimedExitCode}, kernel observed: ${list}`);
    return null;
  }

  /** The same text as Python's `to_json(indent)`: the canonical payload plus the seal. */
  toJSON(indent = 2) {
    return pyDumps({ ...this.canonicalPayload(), bundle_sha256: this.bundle_sha256 }, { sortKeys: true, indent });
  }

  /** Read a bundle written by `toJSON` (from either adapter), keeping its seal for `verifyIntegrity`. */
  static fromJSON(text) {
    const data = typeof text === 'string' ? JSON.parse(text) : text;
    return new EvidenceBundle({ ...data, bundle_sha256: data.bundle_sha256 || 'unsealed' });
  }
}
