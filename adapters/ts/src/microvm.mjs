/**
 * Shared L2 Guest-Kernel recorder for Linux microVM sandboxes: a port of the
 * recording core of adapters/python/raytrace_adapters/microvm.py.
 *
 * It sends the VM the same shell scripts as the Python RayTraceSandbox
 * (test/commands-parity.test.mjs compares them), so both adapters install the
 * same pinned runsc, run the same collector.py, and read the same runtime.db.
 */
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { parseRuntimeDb } from './runtime-db.mjs';
import { pyDumps, shlexQuote } from './pyjson.mjs';
import { UnsupportedRuntimeError } from './transport.mjs';

export const RUNSC_RELEASE = '20260817.0';
export const RAYTRACE_REPO = 'https://github.com/RayTrace-Inc/RayTrace.git';
export const RAYTRACE_BRANCH = 'main';
export const SOCKET_PATH = '/run/raytace/events.sock';
export const DB_PATH = '/var/lib/raytace/runtime.db';
export const TRACE_CONFIG_PATH = '/etc/raytace/gvisor.json';
export const CORE_ROOT = '/opt/raytace';
export const BUNDLE_DIR = '/var/lib/raytace/bundle';
export const RUNSC_ROOT = '/var/lib/raytace/runsc-root';

const hex = (bytes) => randomBytes(bytes).toString('hex');
const sleep = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

export class RayTraceSandbox {
  /**
   * @param {object} transport see transport.mjs
   * @param {object} [options]
   * @param {string} [options.workspace='/workspace']
   * @param {string[]} [options.watchedPaths] @param {string[]} [options.restrictedPaths]
   * @param {boolean} [options.stripSudo=false] remove passwordless sudo on the VM first
   * @param {string|null} [options.agentUser='1000:1000'] the uid:gid `exec` runs as by default; null runs as the container's root
   * @param {string} [options.sessionId] @param {string} [options.raytraceRepo] @param {string} [options.raytraceBranch]
   * @param {string} [options.assuranceLevel='L2']
   */
  constructor(transport, {
    workspace = '/workspace', watchedPaths = [], restrictedPaths = [], stripSudo = false, agentUser = '1000:1000',
    sessionId, raytraceRepo = RAYTRACE_REPO, raytraceBranch = RAYTRACE_BRANCH, assuranceLevel = 'L2',
  } = {}) {
    this.transport = transport;
    this.workspace = workspace;
    this.sessionId = sessionId || hex(6);
    this.hostWorkspace = workspace;
    this.hostHome = '/home/agent';
    this.watchedPaths = [...watchedPaths];
    this.restrictedPaths = [...restrictedPaths];
    this.stripSudo = stripSudo;
    this.agentUser = agentUser;
    this.raytraceSid = `rtp-${randomUUID().replaceAll('-', '')}`;
    // 64 lowercase hex characters, as gvisor-forwarder.mjs requires of a container ID.
    this.containerId = hex(32);
    this.raytraceRepo = raytraceRepo;
    this.raytraceBranch = raytraceBranch;
    this.assuranceLevel = assuranceLevel;
    this.callSeq = 0;
    this.bootstrapped = false;
  }

  /** Install what's missing, start collector.py, boot the runsc container, then check the isolation. */
  async start() {
    if (this.bootstrapped) return this;
    await this.bootstrapRuntime();
    await this.startCollector();
    await this.startContainer();
    await this.checkIsolation();
    this.bootstrapped = true;
    return this;
  }

  bootstrapScript() {
    let script = `
set -euo pipefail
mkdir -p /opt/raytace /etc/raytace /var/lib/raytace /var/lib/raytace/containers /var/lib/raytace/guardrails /run/raytace ${this.hostWorkspace} ${this.hostHome} ${this.workspace} /home/agent ${BUNDLE_DIR} ${RUNSC_ROOT}
chmod 700 /etc/raytace /var/lib/raytace /run/raytace
chown 1000:1000 ${this.hostWorkspace} ${this.hostHome} ${this.workspace} /home/agent 2>/dev/null || true
chmod 755 ${this.hostWorkspace} ${this.hostHome} ${this.workspace} /home/agent

if [ ! -x /usr/local/bin/runsc ]; then
python3 - <<'PY'
import hashlib, platform, urllib.request
from pathlib import Path

arch = {'aarch64': 'aarch64', 'x86_64': 'x86_64'}[platform.machine()]
base = 'https://storage.googleapis.com/gvisor/releases/release/${RUNSC_RELEASE}/' + arch + '/'
binary = urllib.request.urlopen(base + 'runsc', timeout=120).read()
checksum = urllib.request.urlopen(base + 'runsc.sha512', timeout=30).read().decode().split()[0]
if hashlib.sha512(binary).hexdigest() != checksum:
    raise SystemExit('runsc sha512 mismatch')
p = Path('/usr/local/bin/runsc')
p.write_bytes(binary)
p.chmod(0o755)
PY
fi

if [ ! -f ${CORE_ROOT}/collector.py ] || [ ! -d /opt/raytrace-src/proxy ]; then
  rm -rf /opt/raytrace-src
  git clone --depth 1 --branch ${shlexQuote(this.raytraceBranch)} ${shlexQuote(this.raytraceRepo)} /opt/raytrace-src
  python3 - <<'PY'
import sys
from pathlib import Path
sys.path.insert(0, '/opt/raytrace-src/worker/sandbox')
import setup as rt_setup
rt_setup.copy_core(Path('${CORE_ROOT}'))
PY
fi

python3 - <<'PY'
import json, platform, sys
from pathlib import Path
sys.path.insert(0, '${CORE_ROOT}')
import setup as rt_setup
arch = {'aarch64': 'aarch64', 'x86_64': 'x86_64'}[platform.machine()]
cfg = rt_setup.trace_config(arch, Path('${CORE_ROOT}/syscall_catalog.sql').read_text(), '${SOCKET_PATH}')
Path('${TRACE_CONFIG_PATH}').write_text(json.dumps(cfg, indent=2))
PY
`;
    if (this.stripSudo) {
      script += "\nrm -f /etc/sudoers.d/* 2>/dev/null || true\n"
        + "sed -i '/NOPASSWD/d' /etc/sudoers 2>/dev/null || true\n"
        + 'chmod 000 /usr/bin/sudo 2>/dev/null || true\n';
    }
    return script;
  }

  async bootstrapRuntime() {
    const res = await this.transport.runHost(this.bootstrapScript(), { asRoot: true, timeout: 240 });
    if (res.exit_code !== 0) {
      throw new Error(`RayTrace bootstrap failed on ${this.transport.provider} (rc=${res.exit_code}):\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
    }
  }

  collectorScript() {
    return `
python3 - <<'PY'
import os, signal, subprocess, time
from pathlib import Path

pid_file = Path('/var/lib/raytace/collector.pid')
if pid_file.exists():
    try:
        old_pid = int(pid_file.read_text().strip())
        os.kill(old_pid, signal.SIGTERM)
        time.sleep(0.2)
    except Exception:
        pass

for p in ('${SOCKET_PATH}', '${DB_PATH}', '${DB_PATH}-wal', '${DB_PATH}-shm', '/var/lib/raytace/collector.log'):
    try:
        Path(p).unlink()
    except FileNotFoundError:
        pass

log = open('/var/lib/raytace/collector.log', 'ab')
proc = subprocess.Popen(
    ['python3', '-u', '${CORE_ROOT}/collector.py', '--socket', '${SOCKET_PATH}', '--database', '${DB_PATH}'],
    stdin=subprocess.DEVNULL,
    stdout=log,
    stderr=subprocess.STDOUT,
    start_new_session=True,
    close_fds=True,
)
pid_file.write_text(str(proc.pid))

sock = Path('${SOCKET_PATH}')
for _ in range(80):
    if sock.exists():
        print(f'collector started pid={proc.pid}', flush=True)
        raise SystemExit(0)
    if proc.poll() is not None:
        break
    time.sleep(0.1)

print('collector failed to open socket:', Path('/var/lib/raytace/collector.log').read_text(errors='replace'))
raise SystemExit(1)
PY
`;
  }

  async startCollector() {
    const containerMeta = pyDumps({ id: this.raytraceSid, workspace: this.hostWorkspace, home: this.hostHome });
    const guardrails = pyDumps({ restricted: this.restrictedPaths, watched: this.watchedPaths });
    await this.transport.writeBytes(`/var/lib/raytace/containers/${this.containerId}.json`, Buffer.from(containerMeta, 'utf8'));
    await this.transport.writeBytes(`/var/lib/raytace/guardrails/${this.raytraceSid}.json`, Buffer.from(guardrails, 'utf8'));
    const res = await this.transport.runHost(this.collectorScript(), { asRoot: true, timeout: 60 });
    if (res.exit_code !== 0) throw new Error(`Failed to start collector.py (rc=${res.exit_code}):\n${res.stdout}\n${res.stderr}`);
  }

  containerScript() {
    return `
set -euo pipefail
cd ${BUNDLE_DIR}
rm -f config.json
/usr/local/bin/runsc spec
python3 - <<'PY'
import json, os
from pathlib import Path

cfg = json.loads(Path('${BUNDLE_DIR}/config.json').read_text())
cfg['root']['path'] = '/'
cfg['root']['readonly'] = False
cfg['process']['terminal'] = False
cfg['process']['cwd'] = '${this.workspace}'
cfg['process']['args'] = ['/bin/sh', '-c', 'while true; do sleep 3600; done']
cfg['process']['env'] = [
    'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    'HOME=/home/agent',
    'RAYTRACE_SESSION=${this.sessionId}',
]
# Keep host network namespace so outbound HTTPS works cleanly without Docker bridges
cfg['linux']['namespaces'] = [
    ns for ns in cfg['linux'].get('namespaces', []) if ns.get('type') != 'network'
]
mounts = cfg.get('mounts', [])
# Ensure workspace, home, tmp are writable and host raytace dirs are masked out
mounts.extend([
    {'destination': '/tmp', 'type': 'tmpfs', 'source': 'tmpfs', 'options': ['nosuid', 'nodev', 'exec', 'mode=1777']},
    {'destination': '/run/raytace', 'type': 'tmpfs', 'source': 'tmpfs', 'options': ['ro', 'size=4k']},
    {'destination': '/var/lib/raytace', 'type': 'tmpfs', 'source': 'tmpfs', 'options': ['ro', 'size=4k']},
    {'destination': '/etc/raytace', 'type': 'tmpfs', 'source': 'tmpfs', 'options': ['ro', 'size=4k']},
])
cfg['mounts'] = mounts
Path('${BUNDLE_DIR}/config.json').write_text(json.dumps(cfg, indent=2))
PY
/usr/local/bin/runsc --root=${RUNSC_ROOT} --network=host --overlay2=none --file-access=shared --pod-init-config=${TRACE_CONFIG_PATH} create --bundle=${BUNDLE_DIR} ${this.containerId} </dev/null >/var/lib/raytace/runsc.log 2>&1 || (cat /var/lib/raytace/runsc.log; exit 1)
/usr/local/bin/runsc --root=${RUNSC_ROOT} --network=host --overlay2=none --file-access=shared start ${this.containerId} </dev/null >>/var/lib/raytace/runsc.log 2>&1 || (cat /var/lib/raytace/runsc.log; exit 1)
/usr/local/bin/runsc --root=${RUNSC_ROOT} state ${this.containerId}
`;
  }

  async startContainer() {
    const res = await this.transport.runHost(this.containerScript(), { asRoot: true, timeout: 60 });
    if (res.exit_code !== 0) {
      throw new Error(`Failed to start gVisor container ${this.containerId} (rc=${res.exit_code}):\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
    }
  }

  /**
   * The checks behind the L2 label, run from the VM so they leave no exec in the
   * evidence: recorder state is root-only (0700), the collector socket is up, the
   * container masks every recorder directory, and runsc was not started with a
   * --TESTONLY flag. Any failure throws instead of labelling weaker evidence L2.
   */
  isolationScript() {
    return `
set -u
fail() { echo "ISOLATION_FAIL: $*"; exit 3; }
for d in /etc/raytace /var/lib/raytace /run/raytace; do
  [ "$(stat -c '%a %u' "$d")" = "700 0" ] || fail "$d is not root-only 0700"
done
[ -S ${SOCKET_PATH} ] || fail "collector socket ${SOCKET_PATH} is missing"
python3 - <<'PY' || exit 3
import json
from pathlib import Path
cfg = json.loads(Path('${BUNDLE_DIR}/config.json').read_text())
masked = {m['destination'] for m in cfg.get('mounts', []) if m.get('type') == 'tmpfs' and 'ro' in m.get('options', [])}
missing = sorted({'/run/raytace', '/var/lib/raytace', '/etc/raytace'} - masked)
if missing:
    print('ISOLATION_FAIL: container can see ' + ', '.join(missing))
    raise SystemExit(3)
PY
# The bracketed letters keep this script's own command line from matching.
if grep -a -- '--TESTONL[Y]' /proc/[0-9]*/cmdline 2>/dev/null | grep -aq 'runs[c]'; then fail "runsc is running with a test-only flag"; fi
echo ISOLATION_OK
`;
  }

  async checkIsolation() {
    const res = await this.transport.runHost(this.isolationScript(), { asRoot: true, timeout: 30 });
    if (res.exit_code !== 0 || !res.stdout.includes('ISOLATION_OK')) {
      const reason = (res.stdout.match(/ISOLATION_FAIL: (.*)/) ?? [])[1] ?? `isolation check exited ${res.exit_code}: ${res.stderr.trim()}`;
      throw new UnsupportedRuntimeError(`${this.transport.provider} sandbox ${this.transport.sandboxId} cannot be recorded at ${this.assuranceLevel}: ${reason}`);
    }
  }

  /** The `runsc exec` line for a command; the same text as Python's `exec`. */
  execCommand(command, { callId, cwd, env = {}, user } = {}) {
    const envFlags = [
      `--env RAYTRACE_CALL_ID=${shlexQuote(callId)}`,
      `--env RAYTRACE_SESSION=${shlexQuote(this.sessionId)}`,
      '--env HOME=/home/agent',
      '--env RAYTRACE_BROKER=http://127.0.0.1:8799',
      `--env RAYTRACE_WORKSPACE=${shlexQuote(this.workspace)}`,
      '--env PATH=/opt/node22/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    ];
    for (const [key, value] of Object.entries(env)) envFlags.push(`--env ${shlexQuote(`${key}=${value}`)}`);
    const userFlag = user ? `--user ${shlexQuote(user)} ` : '';
    return `/usr/local/bin/runsc --root=${RUNSC_ROOT} exec ${userFlag}--cwd ${shlexQuote(cwd || this.workspace)} `
      + `${envFlags.join(' ')} ${shlexQuote(this.containerId)} /bin/sh -c ${shlexQuote(command)}`;
  }

  /**
   * Run a shell command inside the recorded gVisor container, tagged with a call ID.
   * @returns {Promise<{call_id: string, command: string, exit_code: number, stdout: string, stderr: string}>}
   */
  async exec(command, { callId, cwd, env, user = this.agentUser, timeout = 120 } = {}) {
    if (!this.bootstrapped) await this.start();
    const cid = callId || `call_${String(this.callSeq).padStart(2, '0')}`;
    this.callSeq += 1;
    const res = await this.transport.runHost(this.execCommand(command, { callId: cid, cwd, env, user }), { asRoot: true, timeout });
    return { call_id: cid, command, exit_code: res.exit_code, stdout: res.stdout, stderr: res.stderr };
  }

  /** Write a file into the workspace from outside gVisor (seeding project files). */
  async writeWorkspaceFile(relPath, content) {
    if (!this.bootstrapped) await this.start();
    const full = `${this.hostWorkspace}/${relPath.replace(/^\/+/, '')}`;
    await this.transport.runHost(`mkdir -p ${shlexQuote(posix.dirname(full))}`, { asRoot: true, timeout: 30 });
    await this.transport.writeBytes(full, typeof content === 'string' ? Buffer.from(content, 'utf8') : content);
    await this.transport.runHost(`chown 1000:1000 ${shlexQuote(full)}`, { asRoot: true, timeout: 30 });
  }

  async readWorkspaceFile(relPath) {
    return this.transport.readBytes(`${this.hostWorkspace}/${relPath.replace(/^\/+/, '')}`);
  }

  /** git status and diff of the workspace, computed from outside gVisor. */
  async gitDiff() {
    const ws = shlexQuote(this.hostWorkspace);
    const res = await this.transport.runHost(
      `git config --system --add safe.directory ${ws} 2>/dev/null || true; `
        + `echo '===STATUS==='; git -C ${ws} status --porcelain; echo '===DIFF==='; git -C ${ws} diff`,
      { asRoot: true, timeout: 30 },
    );
    const at = res.stdout.indexOf('===DIFF===');
    const statusPart = at < 0 ? res.stdout : res.stdout.slice(0, at);
    const diffPart = at < 0 ? '' : res.stdout.slice(at + '===DIFF==='.length);
    return {
      status_lines: statusPart.replace('===STATUS===', '').split(/\r?\n/).filter((line) => line.trim()),
      diff: diffPart.trim(),
    };
  }

  async collectorHealthy() {
    const res = await this.transport.runHost(
      `test -S ${SOCKET_PATH} && test -f /var/lib/raytace/collector.pid && kill -0 $(cat /var/lib/raytace/collector.pid) 2>/dev/null`,
      { asRoot: true, timeout: 15 },
    );
    return res.exit_code === 0;
  }

  snapshotScript(snapPath) {
    return `
python3 - <<'PY'
import sqlite3
src = sqlite3.connect('${DB_PATH}')
dst = sqlite3.connect('${snapPath}')
src.backup(dst)
dst.close()
src.close()
PY
`;
  }

  /** Let the collector flush, copy runtime.db off the VM with SQLite's online backup, and seal a bundle. */
  async collectEvidence({ settleSeconds = 0.8 } = {}) {
    if (settleSeconds > 0) await sleep(settleSeconds);
    const healthy = await this.collectorHealthy();
    const snapPath = `/tmp/raytrace-snap-${this.sessionId}.db`;
    const res = await this.transport.runHost(this.snapshotScript(snapPath), { asRoot: true, timeout: 30 });
    if (res.exit_code !== 0) throw new Error(`Failed snapshotting runtime.db: ${res.stderr}`);
    const bytes = await this.transport.readBytes(snapPath);
    await this.transport.runHost(`rm -f ${shlexQuote(snapPath)}`, { asRoot: true, timeout: 15 });
    const dir = mkdtempSync(join(tmpdir(), 'raytrace-evidence-'));
    try {
      const dbPath = join(dir, 'runtime.db');
      writeFileSync(dbPath, bytes);
      return parseRuntimeDb(dbPath, {
        provider: this.transport.provider, sandboxId: this.transport.sandboxId, sessionId: this.sessionId,
        containerId: this.containerId, assuranceLevel: this.assuranceLevel, collectorHealthy: healthy,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Send a sealed bundle off the sandbox to a RayTrace ingest endpoint (same request as Python's `post_evidence`). */
  async postEvidence(bundle, ingestUrl, token, { fetchImpl = fetch } = {}) {
    const res = await fetchImpl(ingestUrl, {
      method: 'POST',
      body: bundle.toJSON(0),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-raytrace-bundle-sha256': bundle.bundle_sha256 },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`ingest answered HTTP ${res.status}`);
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  }

  /** Stop the gVisor container; runtime.db stays readable until the sandbox is torn down. */
  async stop() {
    if (!this.bootstrapped) return;
    await this.transport.runHost(
      `/usr/local/bin/runsc --root=${RUNSC_ROOT} delete --force ${shlexQuote(this.containerId)} 2>/dev/null || true`,
      { asRoot: true, timeout: 30 },
    );
  }
}
