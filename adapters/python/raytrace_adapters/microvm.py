"""Shared L2 Guest-Kernel Recorder for Linux microVM sandboxes (E2B, Modal runtime='vm').

Works without systemd or Docker:
1. Installs pinned gVisor `runsc` (SHA-512 verified) + RayTrace collector.py & engine.py
   from RayTrace-Inc/RayTrace (no-op if prebaked into a custom template/image).
2. Starts `collector.py` as root with 0700 socket & DB directories.
3. Registers `/var/lib/raytace/containers/<cid>.json` + guardrails so `engine.py`
   tracks `/workspace` files, sensitive reads, hidden background writes, and network connects.
4. Runs a persistent gVisor container (`runsc create` + `runsc start`) and routes every
   wrapped `.exec(...)` call through `runsc exec` with `RAYTRACE_CALL_ID` & `RAYTRACE_SESSION`.
5. Pulls `/var/lib/raytace/runtime.db` from outside the gVisor container and returns a
   hash-chained `EvidenceBundle` (and can optionally POST it to a RayTrace ingest endpoint).
"""
from __future__ import annotations

import base64
import hashlib
import io
import json
import math
import os
import posixpath
import shlex
import tarfile
import tempfile
import threading
import time
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Iterable

from .evidence import EvidenceBundle, ExecResult, parse_runtime_db
from .transport import SandboxTransport

RUNSC_RELEASE = "20260817.0"
RAYTRACE_REPO = "https://github.com/RayTrace-Inc/RayTrace.git"
RAYTRACE_BRANCH = "main"
SOCKET_PATH = "/run/raytace/events.sock"
DB_PATH = "/var/lib/raytace/runtime.db"
TRACE_CONFIG_PATH = "/etc/raytace/gvisor.json"
CORE_ROOT = "/opt/raytace"
BUNDLE_DIR = "/var/lib/raytace/bundle"
RUNSC_ROOT = "/var/lib/raytace/runsc-root"


_INSTALL_HOOK_NODE = r"""# The recorder checks the resolved executable. Upgrade older adapter symlinks too.
if [ "$NEED_NODE" -eq 1 ] || [ "$(readlink /usr/local/bin/node || true)" = /opt/node22/bin/node ]; then
  NODE_TMP=$(mktemp /usr/local/bin/.raytrace-node.XXXXXXXX)
  trap 'rm -f "$NODE_TMP"' EXIT
  install -m 0755 /opt/node22/bin/node "$NODE_TMP"
  mv -Tf "$NODE_TMP" /usr/local/bin/node
  trap - EXIT
  hash -r
fi"""


# Stage outside the guest workspace, then publish via the verified directory.
# Replacing the entry lets us seed the same file twice without writing through
# a workload-owned inode or following a link.
_INSTALL_SEEDED_FILE = """
import os, secrets, shutil, stat, sys
source, path, uid, gid = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
*parents, name = [p for p in path.split("/") if p]
fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
for part in parents:
    try:
        os.mkdir(part, mode=0o755, dir_fd=fd)
    except FileExistsError:
        pass
    child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
    os.close(fd)
    fd = child
try:
    info = os.stat(name, dir_fd=fd, follow_symlinks=False)
except FileNotFoundError:
    pass
else:
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        sys.exit("expected a regular file with a single link")
tmp = ".raytrace-" + secrets.token_hex(16)
target = os.open(tmp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=fd)
try:
    with os.fdopen(target, "wb") as out, open(source, "rb") as src:
        shutil.copyfileobj(src, out)
        out.flush()
        os.fchown(target, uid, gid)
        os.fchmod(target, 0o644)
    os.replace(tmp, name, src_dir_fd=fd, dst_dir_fd=fd)
except BaseException:
    os.unlink(tmp, dir_fd=fd)
    raise
"""


class IncompleteEvidenceError(RuntimeError):
    """A partial export was saved. Inspect status and files before using it."""

    def __init__(self, status: dict[str, Any], files: dict[str, Path]) -> None:
        self.status = status
        self.files = files
        super().__init__(f"Evidence export incomplete: {status.get('incomplete_reasons')}")


def _check_runtime_copy(status: dict[str, Any], stdout: str) -> None:
    """Marks `status` incomplete unless the runtime.db copy reaches where each source ended.

    An exporter without `sources` (an older one in the VM image) gives no boundary to check.
    """
    sources = status.get("sources")
    if not isinstance(sources, dict):
        return
    copies = [line.partition(":")[2] for line in stdout.splitlines() if line.startswith("COPY_STATUS:")]
    try:
        copy = json.loads(copies[0]) if len(copies) == 1 else None
    except json.JSONDecodeError:
        copy = None
    copy = copy if isinstance(copy, dict) else {}
    status["runtime_db_copy"] = copy
    problems = []
    for source, key in (("process_events", "events_max_id"), ("filesystem_facts", "facts_max_id")):
        boundary = ((sources.get(source) or {}).get("boundary") or {}).get("id")
        if boundary is None:
            continue  # that source already says why it has no end
        if type(boundary) is not int or type(copy.get(key)) is not int:  # a bool is an int to isinstance
            problem = "runtime_db_copy_unverified"
        elif copy[key] < boundary:
            problem = "runtime_db_behind_boundary"
        else:
            continue
        if problem not in problems:
            problems.append(problem)
    if problems:
        status["complete"] = False
        status["incomplete_reasons"] = [*(status.get("incomplete_reasons") or []), *problems]


def _detach_stdio(command: str) -> str:
    """Run a VM command on files instead of the provider's pipes, then replay its output and exit code.

    A background process the command leaves behind inherits its stdout and stderr. On pipes that
    holds the provider's stream open until the timeout, long after the command itself has exited.
    The sizes are read first so a process that is still writing cannot prolong the replay.
    """
    return f"""d=$(mktemp -d /tmp/raytrace-run.XXXXXX) || exit 125
trap 'rm -rf -- "$d"' EXIT
{command} </dev/null >"$d/out" 2>"$d/err"
rc=$?
head -c "$(wc -c <"$d/out")" "$d/out"
head -c "$(wc -c <"$d/err")" "$d/err" >&2
exit $rc"""


class RayTraceSandbox:
    """Provider-agnostic L2 guest-kernel recorded sandbox wrapper."""

    def __init__(
        self,
        transport: SandboxTransport,
        *,
        workspace: str = "/workspace",
        watched_paths: Iterable[str] = (),
        restricted_paths: Iterable[str] = (),
        strip_sudo: bool = False,
        session_id: str | None = None,
        raytrace_repo: str = RAYTRACE_REPO,
        raytrace_branch: str = RAYTRACE_BRANCH,
        assurance_level: str = "L2",
    ) -> None:
        self.transport = transport
        self.workspace = workspace
        self.session_id = session_id or uuid.uuid4().hex[:12]
        self.host_workspace = workspace
        self.host_home = "/home/agent"
        self.watched_paths = list(watched_paths)
        self.restricted_paths = list(restricted_paths)
        self.strip_sudo = strip_sudo
        self.raytrace_sid = "rtp-" + uuid.uuid4().hex
        # 64 lowercase hex chars required by gvisor-forwarder.mjs CONTAINER_ID regex
        self.container_id = uuid.uuid4().hex + uuid.uuid4().hex
        self.raytrace_repo = raytrace_repo
        self.raytrace_branch = raytrace_branch
        self.assurance_level = assurance_level
        self._call_seq = 0
        self._bootstrapped = False
        self._dashboard_enabled = False
        self._claude_ready = False
        self._claude_version: str | None = None
        self._setup_lock = threading.RLock()
        self._prepared_agent_homes: set[str] = {posixpath.normpath(self.host_home)}
        self._claude_runs: int = 0
        self._claude_launches: list[dict[str, Any]] = []
        self._expected_claude_session_ids: set[str] = set()
        self._setup_session_ids: set[str] = set()
        self._setup_snapshot_taken: bool = False
        self._exec_before_claude: bool = False
        self._first_claude_launch_ms: int | None = None
        self._session_started_ms: int = int(time.time() * 1000)
        self._watch_end_ids: list[str] = []
        self.last_export_status: dict[str, Any] | None = None
        self._api_token: str | None = None
        self._sandbox_token: str | None = None

    def _cleanup_partial_start(self) -> None:
        """Reconcile partially started collector/container resources after a failed start()."""
        cleanup_cmd = (
            f"/usr/local/bin/runsc --root={RUNSC_ROOT} delete -force {shlex.quote(self.container_id)} 2>/dev/null || true; "
            f"if [ -f /var/lib/raytace/collector.pid ]; then "
            f"kill $(cat /var/lib/raytace/collector.pid) 2>/dev/null || true; "
            f"rm -f /var/lib/raytace/collector.pid; fi; "
            f"rm -f {shlex.quote(SOCKET_PATH)}"
        )
        try:
            self.transport.run_host(cleanup_cmd, as_root=True, timeout=30)
        except Exception:
            pass

    def start(self) -> "RayTraceSandbox":
        """Install (if needed), start collector.py, and boot the persistent runsc container."""
        with self._setup_lock:
            if self._bootstrapped:
                return self
            self._bootstrap_runtime()
            return self._start_prepared_runtime()

    def _start_prepared_runtime(self) -> "RayTraceSandbox":
        """Start recording after runtime setup; caller holds _setup_lock."""
        try:
            self._start_collector()
            self._start_container()
        except Exception:
            self._cleanup_partial_start()
            raise
        self._bootstrapped = True
        return self

    def _bootstrap_runtime(self) -> None:
        script = f"""
set -euo pipefail
mkdir -p /opt/raytace /etc/raytace /var/lib/raytace /var/lib/raytace/containers /var/lib/raytace/guardrails /run/raytace {self.host_workspace} {self.host_home} {self.workspace} /home/agent {BUNDLE_DIR} {RUNSC_ROOT}
chmod 700 /etc/raytace /var/lib/raytace /run/raytace
chown 1000:1000 {self.host_workspace} {self.host_home} {self.workspace} /home/agent 2>/dev/null || true
chmod 755 {self.host_workspace} {self.host_home} {self.workspace} /home/agent

if [ ! -x /usr/local/bin/runsc ]; then
python3 - <<'PY'
import hashlib, platform, urllib.request
from pathlib import Path

arch = {{'aarch64': 'aarch64', 'x86_64': 'x86_64'}}[platform.machine()]
base = 'https://storage.googleapis.com/gvisor/releases/release/{RUNSC_RELEASE}/' + arch + '/'
binary = urllib.request.urlopen(base + 'runsc', timeout=120).read()
checksum = urllib.request.urlopen(base + 'runsc.sha512', timeout=30).read().decode().split()[0]
if hashlib.sha512(binary).hexdigest() != checksum:
    raise SystemExit('runsc sha512 mismatch')
p = Path('/usr/local/bin/runsc')
p.write_bytes(binary)
p.chmod(0o755)
PY
fi

if [ ! -f {CORE_ROOT}/collector.py ] || [ ! -d /opt/raytrace-src/proxy ]; then
  rm -rf /opt/raytrace-src
  git clone --depth 1 --branch {shlex.quote(self.raytrace_branch)} {shlex.quote(self.raytrace_repo)} /opt/raytrace-src
  python3 - <<'PY'
import sys
from pathlib import Path
sys.path.insert(0, '/opt/raytrace-src/worker/sandbox')
import setup as rt_setup
rt_setup.copy_core(Path('{CORE_ROOT}'))
PY
fi

python3 - <<'PY'
import json, platform, sys
from pathlib import Path
sys.path.insert(0, '{CORE_ROOT}')
import setup as rt_setup
arch = {{'aarch64': 'aarch64', 'x86_64': 'x86_64'}}[platform.machine()]
cfg = rt_setup.trace_config(arch, Path('{CORE_ROOT}/syscall_catalog.sql').read_text(), '{SOCKET_PATH}')
Path('{TRACE_CONFIG_PATH}').write_text(json.dumps(cfg, indent=2))
PY
"""
        if self.strip_sudo:
            script += (
                "\nrm -f /etc/sudoers.d/* 2>/dev/null || true\n"
                "sed -i '/NOPASSWD/d' /etc/sudoers 2>/dev/null || true\n"
                "chmod 000 /usr/bin/sudo 2>/dev/null || true\n"
            )

        res = self.transport.run_host(script, as_root=True, timeout=240)
        if res.exit_code != 0:
            raise RuntimeError(
                f"RayTrace bootstrap failed on {self.transport.provider} "
                f"(rc={res.exit_code}):\nstdout: {res.stdout}\nstderr: {res.stderr}"
            )

    def _start_collector(self) -> None:
        container_meta = json.dumps(
            {
                "id": self.raytrace_sid,
                "workspace": self.host_workspace,
                "home": self.host_home,
            }
        )
        guardrails = json.dumps(
            {
                "restricted": self.restricted_paths,
                "watched": self.watched_paths,
            }
        )
        self.transport.write_bytes(
            f"/var/lib/raytace/containers/{self.container_id}.json",
            container_meta.encode("utf-8"),
        )
        self.transport.write_bytes(
            f"/var/lib/raytace/guardrails/{self.raytrace_sid}.json",
            guardrails.encode("utf-8"),
        )

        script = f"""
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

for p in ('{SOCKET_PATH}', '{DB_PATH}', '{DB_PATH}-wal', '{DB_PATH}-shm', '/var/lib/raytace/collector.log'):
    try:
        Path(p).unlink()
    except FileNotFoundError:
        pass

log = open('/var/lib/raytace/collector.log', 'ab')
proc = subprocess.Popen(
    ['python3', '-u', '{CORE_ROOT}/collector.py', '--socket', '{SOCKET_PATH}', '--database', '{DB_PATH}'],
    stdin=subprocess.DEVNULL,
    stdout=log,
    stderr=subprocess.STDOUT,
    start_new_session=True,
    close_fds=True,
)
pid_file.write_text(str(proc.pid))

sock = Path('{SOCKET_PATH}')
for _ in range(80):
    if sock.exists():
        print(f'collector started pid={{proc.pid}}', flush=True)
        raise SystemExit(0)
    if proc.poll() is not None:
        break
    time.sleep(0.1)

print('collector failed to open socket:', Path('/var/lib/raytace/collector.log').read_text(errors='replace'))
if proc.poll() is None:
    try:
        proc.terminate()
    except Exception:
        pass
raise SystemExit(1)
PY
"""
        res = self.transport.run_host(script, as_root=True, timeout=60)
        if res.exit_code != 0:
            raise RuntimeError(
                f"Failed to start collector.py (rc={res.exit_code}):\n{res.stdout}\n{res.stderr}"
            )

    def _start_container(self) -> None:
        script = f"""
set -euo pipefail
cd {BUNDLE_DIR}
rm -f config.json
/usr/local/bin/runsc spec
python3 - <<'PY'
import json, os
from pathlib import Path

cfg = json.loads(Path('{BUNDLE_DIR}/config.json').read_text())
cfg['root']['path'] = '/'
cfg['root']['readonly'] = False
cfg['process']['terminal'] = False
cfg['process']['cwd'] = '{self.workspace}'
cfg['process']['args'] = ['/bin/sh', '-c', 'while true; do sleep 3600; done']
cfg['process']['env'] = [
    'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    'HOME=/home/agent',
    'RAYTRACE_SESSION={self.session_id}',
]
# Keep host network namespace so outbound HTTPS works cleanly without Docker bridges
cfg['linux']['namespaces'] = [
    ns for ns in cfg['linux'].get('namespaces', []) if ns.get('type') != 'network'
]
mounts = cfg.get('mounts', [])
# Ensure workspace, home, tmp are writable and host raytace dirs are masked out
mounts.extend([
    {{'destination': '/tmp', 'type': 'tmpfs', 'source': 'tmpfs', 'options': ['nosuid', 'nodev', 'exec', 'mode=1777']}},
    {{'destination': '/run/raytace', 'type': 'tmpfs', 'source': 'tmpfs', 'options': ['ro', 'size=4k']}},
    {{'destination': '/var/lib/raytace', 'type': 'tmpfs', 'source': 'tmpfs', 'options': ['ro', 'size=4k']}},
    {{'destination': '/etc/raytace', 'type': 'tmpfs', 'source': 'tmpfs', 'options': ['ro', 'size=4k']}},
])
cfg['mounts'] = mounts
Path('{BUNDLE_DIR}/config.json').write_text(json.dumps(cfg, indent=2))
PY
/usr/local/bin/runsc --root={RUNSC_ROOT} --network=host --overlay2=none --file-access=shared --pod-init-config={TRACE_CONFIG_PATH} create --bundle={BUNDLE_DIR} {self.container_id} </dev/null >/var/lib/raytace/runsc.log 2>&1 || (cat /var/lib/raytace/runsc.log; exit 1)
/usr/local/bin/runsc --root={RUNSC_ROOT} --network=host --overlay2=none --file-access=shared start {self.container_id} </dev/null >>/var/lib/raytace/runsc.log 2>&1 || (cat /var/lib/raytace/runsc.log; exit 1)
/usr/local/bin/runsc --root={RUNSC_ROOT} state {self.container_id}
"""
        res = self.transport.run_host(script, as_root=True, timeout=60)
        if res.exit_code != 0:
            raise RuntimeError(
                f"Failed to start gVisor container {self.container_id} (rc={res.exit_code}):\n"
                f"stdout: {res.stdout}\nstderr: {res.stderr}"
            )

    def exec(
        self,
        command: str,
        *,
        call_id: str | None = None,
        cwd: str | None = None,
        env: dict[str, str] | None = None,
        user: str | None = None,
        timeout: int = 120,
        session_only: bool = False,
    ) -> ExecResult:
        """Run in gVisor. session_only leaves the root unmarked unless call_id is explicit."""
        if self._dashboard_enabled and self._claude_runs == 0:
            self._exec_before_claude = True
        return self._exec(command, call_id=call_id, cwd=cwd, env=env, user=user, timeout=timeout,
                          session_only=session_only and not call_id)

    def _exec(
        self, command: str, *, call_id: str | None, env: dict[str, str] | None,
        user: str | None, timeout: int, session_only: bool, cwd: str | None = None,
        launch_id: str | None = None, detach_stdio: bool = False,
    ) -> ExecResult:
        if not self._bootstrapped:
            self.start()
        cid = call_id or f"call_{self._call_seq:02d}"
        self._call_seq += 1
        workdir = cwd or self.workspace

        caller_env = env or {}
        env_map: dict[str, str] = {
            "RAYTRACE_SESSION": self.session_id,
            "HOME": self.host_home,
            "RAYTRACE_BROKER": "http://127.0.0.1:8799",
            "RAYTRACE_WORKSPACE": self.workspace,
            "PATH": "/opt/node22/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        }
        # The long-lived harness carries only a session. Its hooks supply per-tool IDs.
        if not session_only:
            env_map["RAYTRACE_CALL_ID"] = cid
        if launch_id:
            env_map["RAYTRACE_LAUNCH_ID"] = launch_id
        protected_keys = {"RAYTRACE_SESSION", "RAYTRACE_BROKER", "RAYTRACE_WORKSPACE", "RAYTRACE_LAUNCH_ID", "RAYTRACE_CALL_ID"}
        for k, v in caller_env.items():
            key = k.partition("=")[0]
            if key in protected_keys:
                continue
            if key in ("HOME", "PATH") and not str(v).strip():
                raise ValueError(f"{key} environment override must be non-empty")
            env_map[key] = str(v)
        env_flags = [f"--env {shlex.quote(f'{k}={v}')}" for k, v in env_map.items()]

        user_flag = f"--user {shlex.quote(user)} " if user else ""
        # runsc's initial process has no guest exec event. Re-exec in place so
        # even shell-only calls have a tagged exec to join to the process exit.
        # Forward argv verbatim and leave session-only harness launches alone.
        launcher = "" if session_only else """/bin/sh -c 'exec "$@"' sh """
        runsc_cmd = (
            f"/usr/local/bin/runsc --root={RUNSC_ROOT} exec "
            f"{user_flag}"
            f"--cwd {shlex.quote(workdir)} "
            f"{' '.join(env_flags)} "
            f"{shlex.quote(self.container_id)} "
            f"{launcher}/bin/sh -c {shlex.quote(command)}"
        )
        if detach_stdio:
            runsc_cmd = _detach_stdio(runsc_cmd)
        res = self.transport.run_host(runsc_cmd, as_root=True, timeout=timeout)
        return ExecResult(
            call_id=cid,
            command=command,
            exit_code=res.exit_code,
            stdout=res.stdout,
            stderr=res.stderr,
        )

    def upload_repo(self, local_dir: Path | str) -> str:
        """Upload a repo into `/workspace` and return HEAD sha if git.

        With auto_start=False, stage it before starting the recorder so the
        repo is the initial file baseline rather than a recorded agent change.
        """
        root = Path(local_dir).resolve()
        if not root.is_dir():
            raise ValueError(f"upload_repo path is not a directory: {root}")
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tf:
            for item in sorted(root.rglob("*")):
                rel = item.relative_to(root)
                if any(part in ("__pycache__", "node_modules", ".venv") for part in rel.parts):
                    continue
                tf.add(item, arcname=str(rel), recursive=False)
        with self._setup_lock:
            cold_start = not self._bootstrapped
            if cold_start:
                self._bootstrap_runtime()
            archive_path = f"/tmp/raytrace-repo-{self.session_id}.tar.gz"
            self.transport.write_bytes(archive_path, buf.getvalue())
            extract_cmd = (
                f"set -e; rm -rf {shlex.quote(self.host_workspace)}/* {shlex.quote(self.host_workspace)}/.[!.]* 2>/dev/null || true; "
                f"tar -xzf {shlex.quote(archive_path)} -C {shlex.quote(self.host_workspace)}; "
                f"rm -f {shlex.quote(archive_path)}; "
                f"chown -R 1000:1000 {shlex.quote(self.host_workspace)} {shlex.quote(self.host_home)}; "
                f"git config --system --add safe.directory {shlex.quote(self.host_workspace)} 2>/dev/null || true; "
                f"git -C {shlex.quote(self.host_workspace)} rev-parse HEAD 2>/dev/null || true"
            )
            res = self.transport.run_host(extract_cmd, as_root=True, timeout=120)
            if res.exit_code != 0:
                raise RuntimeError(f"upload_repo failed: {res.stderr}")
            if cold_start:
                self._start_prepared_runtime()
            return res.stdout.strip()

    def git_diff(self) -> dict[str, Any]:
        """Compute independent git status and unified diff from outside gVisor."""
        cmd = (
            f"git config --system --add safe.directory {shlex.quote(self.host_workspace)} 2>/dev/null || true; "
            f"echo '===STATUS==='; git -C {shlex.quote(self.host_workspace)} status --porcelain; "
            f"echo '===DIFF==='; git -C {shlex.quote(self.host_workspace)} diff"
        )
        res = self.transport.run_host(cmd, as_root=True, timeout=30)
        status_part, _, diff_part = res.stdout.partition("===DIFF===")
        status_lines = [
            line for line in status_part.replace("===STATUS===", "").splitlines() if line.strip()
        ]
        return {
            "status_lines": status_lines,
            "diff": diff_part.strip(),
        }

    def ensure_claude(self) -> str:
        """Ensure Node >=22 and @anthropic-ai/claude-code are installed in the VM image.

        Serialized and idempotent per sandbox; never recursively chowns /workspace or /home/agent.
        """
        with self._setup_lock:
            if self._claude_ready and self._claude_version is not None:
                return self._claude_version
            script = r"""
set -euo pipefail
NEED_NODE=1
if command -v node >/dev/null 2>&1; then
  MAJOR=$(node -v | sed 's/^v//' | cut -d. -f1)
  if [ "$MAJOR" -ge 22 ]; then
    NEED_NODE=0
  fi
fi
if [ "$NEED_NODE" -eq 1 ]; then
  LATEST=$(curl -fsSL https://nodejs.org/dist/index.json | python3 -c "import sys,json; d=json.load(sys.stdin); print([x['version'] for x in d if x['version'].startswith('v22.')][0])")
  curl -fsSL "https://nodejs.org/dist/${LATEST}/node-${LATEST}-linux-x64.tar.xz" -o /tmp/node.tar.xz
  rm -rf /opt/node22 && mkdir -p /opt/node22
  tar -xJf /tmp/node.tar.xz -C /opt/node22 --strip-components=1
  rm -f /tmp/node.tar.xz
  ln -sf /opt/node22/bin/npm /usr/local/bin/npm
  ln -sf /opt/node22/bin/npx /usr/local/bin/npx
fi
""" + _INSTALL_HOOK_NODE + r"""
if ! command -v claude >/dev/null 2>&1; then
  npm install -g @anthropic-ai/claude-code --no-audit --no-fund >/dev/null
  if [ -x /opt/node22/bin/claude ]; then
    ln -sf /opt/node22/bin/claude /usr/local/bin/claude
  fi
fi
# Ensure uid 1000 exists in /etc/passwd for Claude Code (refuses --dangerously-skip-permissions as root)
if ! getent passwd 1000 >/dev/null 2>&1; then
  useradd -u 1000 -d /home/agent -s /bin/bash -M agent 2>/dev/null || true
fi
install -d -m 755 -o 1000 -g 1000 /home/agent
install -d -m 700 -o 1000 -g 1000 /home/agent/.claude
claude --version
"""
            res = self.transport.run_host(script, as_root=True, timeout=240)
            if res.exit_code != 0:
                raise RuntimeError(f"ensure_claude failed (rc={res.exit_code}):\n{res.stdout}\n{res.stderr}")
            version = res.stdout.strip().splitlines()[-1] if res.stdout.strip() else ""
            self._claude_version = version
            self._claude_ready = True
            return version

    @staticmethod
    def _build_managed_settings() -> str:
        hook_cmd = "env -u NODE_OPTIONS -u LD_PRELOAD -u LD_AUDIT /usr/local/bin/node /opt/raytace-claude/hook.mjs"
        settings_obj: dict[str, Any] = {
            "hooks": {
                "PreToolUse": [
                    {
                        "matcher": "Bash|Read|NotebookRead|Write|Edit|MultiEdit|NotebookEdit|Grep|Glob|LS",
                        "hooks": [{"type": "command", "command": hook_cmd, "timeout": 5}],
                    }
                ],
                **{
                    event: [
                        {
                            **({"matcher": "*"} if event == "PostToolUse" else {}),
                            "hooks": [{"type": "command", "command": hook_cmd, "timeout": 15}],
                        }
                    ]
                    for event in ("UserPromptSubmit", "PostToolUse", "Stop", "SubagentStop", "SessionEnd")
                },
            },
        }
        return json.dumps(settings_obj, indent=2)

    def enable_dashboard_capture(self, *, sandbox_name: str | None = None) -> None:
        """Start dashboard capture with shared hooks. Set permissions on run_claude()."""
        with self._setup_lock:
            if not self._bootstrapped:
                self.start()
            if self._dashboard_enabled:
                return
            self.ensure_claude()

            # Both the proxy and managed hooks use this absolute path.
            check_node = r"""
set -eu
if [ ! -e /usr/local/bin/node ] && [ -x /usr/bin/node ]; then
  ln -s /usr/bin/node /usr/local/bin/node
fi
case "$(readlink -f /usr/local/bin/node)" in
  /usr/local/bin/node|/usr/bin/node) test -x /usr/local/bin/node ;;
  *) echo "Managed capture needs Node at /usr/local/bin/node or /usr/bin/node" >&2; exit 1 ;;
esac
"""
            node = self.transport.run_host(check_node, as_root=True, timeout=10)
            if node.exit_code:
                raise RuntimeError(f"Managed hook Node check failed: {node.stderr}")

            api_token = uuid.uuid4().hex + uuid.uuid4().hex[:16]
            viewer_token = hashlib.sha256(f"viewer:{api_token}".encode("utf-8")).hexdigest()
            sandbox_token = uuid.uuid4().hex + uuid.uuid4().hex[:16]
            self._api_token = api_token
            self._sandbox_token = sandbox_token
            name = sandbox_name or f"{self.transport.provider}-{self.session_id[:6]}"

            sandboxes_json = json.dumps(
                {
                    self.raytrace_sid: {
                        "name": name,
                        "token": sandbox_token,
                        "root": self.workspace,
                        "created": int(time.time() * 1000),
                        "provider": self.transport.provider,
                        "assurance_level": self.assurance_level,
                        "container_id": self.container_id,
                    }
                },
                indent=2,
            )
            guardrails_json = json.dumps(
                {"restricted": self.restricted_paths, "watched": self.watched_paths},
                indent=2,
            )
            managed_settings = self._build_managed_settings()

            self.transport.write_bytes("/var/lib/raytace/data/api-token", (api_token + "\n").encode("utf-8"))
            self.transport.write_bytes("/var/lib/raytace/data/sandboxes.json", sandboxes_json.encode("utf-8"))
            self.transport.write_bytes("/etc/raytace/viewer-token", (viewer_token + "\n").encode("utf-8"))
            self.transport.write_bytes("/home/agent/.raytace/sandbox-token", (sandbox_token + "\n").encode("utf-8"))
            self.transport.write_bytes("/opt/raytace-claude/guardrails.json", guardrails_json.encode("utf-8"))
            self.transport.write_bytes("/etc/claude-code/managed-settings.json", managed_settings.encode("utf-8"))

            setup_cmd = r"""
set -euo pipefail
mkdir -p /opt/raytace-claude /etc/claude-code /var/lib/raytace/data /home/agent/.raytace
cp /opt/raytace/claude-hook.mjs /opt/raytace-claude/hook.mjs
chmod 755 /opt/raytace-claude /etc/claude-code
chmod 644 /opt/raytace-claude/hook.mjs /opt/raytace-claude/guardrails.json /etc/claude-code/managed-settings.json
chmod 600 /var/lib/raytace/data/api-token /etc/raytace/viewer-token
chmod 700 /home/agent/.raytace
chown 1000:1000 /home/agent/.raytace /home/agent/.raytace/sandbox-token
chmod 600 /home/agent/.raytace/sandbox-token

python3 - <<'PY'
import os, subprocess, time, urllib.request
from pathlib import Path

# 1. Start viewer.py (:8798)
v_log = open('/var/lib/raytace/viewer.log', 'ab')
v_proc = subprocess.Popen(
    ['python3', '-u', '/opt/raytace/viewer.py'],
    stdin=subprocess.DEVNULL,
    stdout=v_log,
    stderr=subprocess.STDOUT,
    start_new_session=True,
    close_fds=True,
)
Path('/var/lib/raytace/viewer.pid').write_text(str(v_proc.pid))

# 2. Start raytace-proxy.mjs (:8797 + sandbox bridge :8799)
p_env = {
    **os.environ,
    'PORT': '8797',
    'RAYTACE_DATA_DIR': '/var/lib/raytace/data',
    'RAYTACE_DB': '/var/lib/raytace/data/evidence.db',
    'RAYTRACE_BRIDGE_PORT': '8799',
    'RAYTACE_GVISOR_FORWARDER': '0',
    'RAYTACE_EVIDENCE_VIEWER': 'http://127.0.0.1:8798',
}
p_log = open('/var/lib/raytace/proxy.log', 'ab')
p_proc = subprocess.Popen(
    ['/usr/local/bin/node', '--disable-warning=ExperimentalWarning', '/opt/raytrace-src/proxy/raytace-proxy.mjs'],
    env=p_env,
    stdin=subprocess.DEVNULL,
    stdout=p_log,
    stderr=subprocess.STDOUT,
    start_new_session=True,
    close_fds=True,
)
Path('/var/lib/raytace/proxy.pid').write_text(str(p_proc.pid))

# Wait until bridge (:8799) answers /raytace/identity
for _ in range(80):
    try:
        with urllib.request.urlopen('http://127.0.0.1:8799/raytace/identity', timeout=1) as r:
            if r.status == 200:
                print('bridge_and_viewer_ready', flush=True)
                raise SystemExit(0)
    except Exception:
        time.sleep(0.15)

print('proxy log:', Path('/var/lib/raytace/proxy.log').read_text(errors='replace'))
print('viewer log:', Path('/var/lib/raytace/viewer.log').read_text(errors='replace'))
raise SystemExit(1)
PY
"""
            res = self.transport.run_host(setup_cmd, as_root=True, timeout=60)
            if res.exit_code != 0:
                raise RuntimeError(f"enable_dashboard_capture failed (rc={res.exit_code}):\n{res.stdout}\n{res.stderr}")
            self._dashboard_enabled = True

    @staticmethod
    def _write_private_file(path: Path, data: bytes) -> None:
        """Create/overwrite a local artifact strictly as mode 0600 without following symlinks."""
        if path.is_symlink():
            raise ValueError(f"Refusing to write export artifact through symlink: {path}")
        flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(str(path), flags, 0o600)
        try:
            # Windows lacks os.fchmod, so 0600 permission hardening is skipped on non-POSIX hosts.
            if hasattr(os, "fchmod"):
                os.fchmod(fd, 0o600)
            with os.fdopen(fd, "wb") as fh:
                fh.write(data)
        except Exception:
            try:
                os.close(fd)
            except OSError:
                pass
            raise

    def prepare_agent_home(self, home: str, *, verify_in_guest: bool = True) -> None:
        """Provision a per-session HOME under host_home with its protected .raytace/sandbox-token."""
        raw = str(home or "").strip()
        if not raw or not raw.startswith("/"):
            raise ValueError(f"Agent HOME must be a non-root absolute path: {home!r}")
        if ".." in posixpath.normpath(raw).split("/") or ".." in raw.split("/"):
            raise ValueError(f"Agent HOME must not contain parent traversal: {home!r}")
        clean = posixpath.normpath(raw)
        trusted_root = posixpath.normpath(self.host_home)
        if clean != trusted_root and not clean.startswith(trusted_root + "/"):
            raise ValueError(
                f"Agent HOME {clean!r} must reside under trusted home root {trusted_root!r} "
                "(paths outside the home root may be masked by guest tmpfs mounts)"
            )
        if not self._dashboard_enabled or not self._sandbox_token:
            raise RuntimeError("Dashboard capture must be enabled before preparing a managed agent HOME")
        raytace_dir = f"{clean}/.raytace"
        token_path = f"{raytace_dir}/sandbox-token"
        prep_cmd = (
            f"set -eu; "
            f"test ! -L {shlex.quote(clean)}; "
            f"install -d -m 755 -o 1000 -g 1000 {shlex.quote(clean)}; "
            f"test ! -L {shlex.quote(raytace_dir)}; "
            f"install -d -m 700 -o 1000 -g 1000 {shlex.quote(raytace_dir)}; "
            f"test ! -L {shlex.quote(token_path)}"
        )
        prep_res = self.transport.run_host(prep_cmd, as_root=True, timeout=30)
        if prep_res.exit_code != 0:
            raise RuntimeError(
                f"Failed preparing protected .raytace directory for sandbox-token under agent HOME {clean} (rc={prep_res.exit_code}): {prep_res.stderr}"
            )
        self.transport.write_bytes(token_path, (self._sandbox_token + "\n").encode("utf-8"))
        verify_cmd = (
            f"set -eu; "
            f"test ! -L {shlex.quote(raytace_dir)}; "
            f"test ! -L {shlex.quote(token_path)}; "
            f"chown 1000:1000 {shlex.quote(raytace_dir)} {shlex.quote(token_path)}; "
            f"chmod 700 {shlex.quote(raytace_dir)}; "
            f"chmod 600 {shlex.quote(token_path)}; "
            f"test -s {shlex.quote(token_path)}"
        )
        res = self.transport.run_host(verify_cmd, as_root=True, timeout=30)
        if res.exit_code != 0:
            raise RuntimeError(
                f"Failed to verify sandbox-token for agent HOME {clean} (rc={res.exit_code}): {res.stderr}"
            )
        if verify_in_guest:
            guest_check = self._exec(
                f"test -r {shlex.quote(token_path)} && test -s {shlex.quote(token_path)}",
                session_only=True,
                call_id="verify_agent_home",
                env={"HOME": clean},
                user="1000:1000",
                timeout=30,
            )
            if guest_check.exit_code != 0:
                raise RuntimeError(
                    f"Guest UID 1000 cannot read sandbox-token under HOME {clean} (rc={guest_check.exit_code}): {guest_check.stderr}"
                )
        self._prepared_agent_homes.add(clean)

    def _snapshot_pre_launch_setup_transcripts(self) -> None:
        """Record any transcript UUIDs created before the first managed run_claude() launch.

        Reads only filenames (UUID stems) — never transcript contents, prompts, or credentials —
        so setup-only sidecar files can be proven by provenance without waiving unknown empty files.
        Serialized under _setup_lock so concurrent first run_claude() calls cannot race the scan.
        """
        with self._setup_lock:
            if self._setup_snapshot_taken:
                return
            self._setup_snapshot_taken = True
            self._first_claude_launch_ms = int(time.time() * 1000)
            if not self._exec_before_claude:
                return
            homes = sorted(self._prepared_agent_homes | {posixpath.normpath(self.host_home)})
            workspace_slug = posixpath.normpath(self.workspace).replace("/", "-")
            scan_script = f"""
python3 - <<'PY'
import re
from pathlib import Path

uuid_re = re.compile(r'^[0-9a-f]{{8}}-[0-9a-f]{{4}}-[0-9a-f]{{4}}-[0-9a-f]{{4}}-[0-9a-f]{{12}}$')
seen = set()
proxy_dir = Path('/var/lib/raytace/data/claude-code') / {self.raytrace_sid!r}
if proxy_dir.is_dir():
    for entry in proxy_dir.iterdir():
        if entry.is_file() and entry.suffix == '.jsonl' and uuid_re.match(entry.stem):
            seen.add(entry.stem)

slug = {workspace_slug!r}
for home_str in {json.dumps(homes)}:
    root = Path(home_str)
    for base in [root] + ([p for p in root.iterdir() if p.is_dir() and not p.name.startswith('.')] if root.is_dir() else []):
        proj_dir = base / '.claude' / 'projects' / slug
        if proj_dir.is_dir():
            for entry in proj_dir.iterdir():
                if entry.is_file() and entry.suffix == '.jsonl' and uuid_re.match(entry.stem):
                    seen.add(entry.stem)

for sid in sorted(seen):
    print(sid)
PY
"""
            try:
                res = self.transport.run_host(scan_script, as_root=True, timeout=15)
            except Exception:
                return
            if res.exit_code != 0 or not isinstance(res.stdout, str):
                return
            found: set[str] = set()
            for line in res.stdout.splitlines():
                sid = line.strip()
                if len(sid) == 36 and sid.count("-") == 4:
                    try:
                        uuid.UUID(sid)
                    except ValueError:
                        continue
                    found.add(sid)
            if found:
                self._setup_session_ids.update(found - self._expected_claude_session_ids)

    def end_watch(self) -> None:
        """Record the end of an adapter watch while its sandbox is still running.

        Call after the observation period and before pulling evidence. A later
        heartbeat can confirm coverage, but the recorder's marker is the end.
        """
        with self._setup_lock:
            if not self._dashboard_enabled:
                raise RuntimeError("Call enable_dashboard_capture() before ending a watch")
            marker = uuid.uuid4().hex
            result = self._exec(f"exec /bin/true raytrace-watch-end {marker}", call_id=None,
                                cwd=None, env=None, user=None, timeout=15, session_only=True)
            if result.exit_code != 0:
                raise RuntimeError(f"end_watch command failed (rc={result.exit_code})")
            self._watch_end_ids.append(marker)
            # Read only the recorder's original timestamps, outside the workload.
            # A timeout leaves the marker usable but cannot certify coverage.
            self.transport.run_host(f"""
python3 - <<'PYWATCH'
import sqlite3
import time

deadline = time.monotonic() + 10
with sqlite3.connect('file:{DB_PATH}?mode=ro', uri=True, timeout=0.2) as db:
    while time.monotonic() < deadline:
        try:
            row = db.execute('''
                SELECT e.received_ms, s.heartbeat_ms
                FROM runtime_events e
                LEFT JOIN capture_streams s
                  ON s.container_id = e.container_id
                 AND s.id = json_extract(e.body, '$.source_connection_id')
                 AND s.collector_id = json_extract(e.body, '$.source_instance_id')
                 AND s.ended_ms IS NULL
                WHERE e.container_id = ? AND e.kind = 'exec_succeeded'
                  AND json_extract(e.body, '$.argv') = ?
                ORDER BY e.id LIMIT 1
            ''', ({self.container_id!r}, {json.dumps(['/bin/true', 'raytrace-watch-end', marker], separators=(',', ':'))!r})).fetchone()
            if row and row[1] is not None and row[1] > row[0]:
                break
        except sqlite3.OperationalError:
            pass
        time.sleep(0.2)
PYWATCH
""", as_root=True, timeout=15)

    def pull_evidence_db(
        self,
        dest_dir: Path | str,
        *,
        settle_seconds: float = 1.5,
        include_secrets: bool = False,
        require_transcripts: bool | None = None,
        require_closed_turns: bool | None = None,
        expected_session_ids: Iterable[str] | None = None,
        expected_session_count: int | None = None,
        setup_session_ids: Iterable[str] | None = None,
        finalize_wait_ms: int = 5000,
        collect_timeout_seconds: float = 60.0,
    ) -> dict[str, Path]:
        """Merge gVisor kernel events/exits from viewer.py (:8798) into evidence.db, then
        download evidence.db and runtime.db to `dest_dir`.

        `sandboxes.json` and `api-token` are omitted by default; pass `include_secrets=True`
        only when explicitly needed for local dashboard compatibility.

        Process events and file/network facts are each read for up to `collect_timeout_seconds`.
        A partial export raises IncompleteEvidenceError with the saved files and status; its
        `sources` say how far each one got and why it stopped.
        """
        self.last_export_status = None
        if not (math.isfinite(collect_timeout_seconds) and collect_timeout_seconds > 0):
            raise ValueError("collect_timeout_seconds must be a finite number above 0")
        if not self._dashboard_enabled:
            raise RuntimeError("Call enable_dashboard_capture() before running Claude to produce evidence.db")

        out = Path(dest_dir).resolve()
        if not include_secrets:
            stale = [name for name in ("api-token", "sandboxes.json") if (out / name).exists() or (out / name).is_symlink()]
            if stale:
                raise ValueError(
                    f"Destination directory {out} contains stale credential artifacts {stale}; "
                    "use a clean directory for default secret-free export or pass include_secrets=True"
                )
        if not out.exists():
            out.mkdir(parents=True, mode=0o700, exist_ok=True)
            os.chmod(out, 0o700)

        if settle_seconds > 0:
            time.sleep(settle_seconds)

        export_tag = uuid.uuid4().hex[:12]
        tmp_ev = f"/tmp/raytrace-export-evidence.db.{export_tag}"
        tmp_rt = f"/tmp/raytrace-export-runtime.db.{export_tag}"
        agent_homes_json = json.dumps(sorted(self._prepared_agent_homes | {posixpath.normpath(self.host_home)}))
        workspace_slug = posixpath.normpath(self.workspace).replace("/", "-")
        req_tx = bool(self._claude_runs > 0) if require_transcripts is None else bool(require_transcripts)
        req_closed = bool(self._claude_runs > 0) if require_closed_turns is None else bool(require_closed_turns)
        with self._setup_lock:
            expected_sids = (
                sorted({str(s).strip() for s in expected_session_ids if str(s).strip()})
                if expected_session_ids is not None
                else sorted(self._expected_claude_session_ids)
            )
            setup_sids = (
                sorted({str(s).strip() for s in setup_session_ids if str(s).strip()})
                if setup_session_ids is not None
                else sorted(self._setup_session_ids - self._expected_claude_session_ids)
            )
            tracked_launches = [dict(rec) for rec in self._claude_launches]
            watch_end_ids = json.dumps(self._watch_end_ids)
            session_started_ms = int(self._first_claude_launch_ms or self._session_started_ms)
        expected_count = (
            int(expected_session_count)
            if expected_session_count is not None
            else (len(tracked_launches) if tracked_launches else (len(expected_sids) if expected_sids else None))
        )
        unresolved_launches = (
            [rec for rec in tracked_launches if not rec.get("session_id")]
            if expected_session_ids is None
            else []
        )
        expected_launch_ids = [
            str(rec["launch_id"])
            for rec in tracked_launches
            if rec.get("launch_id")
        ] if expected_session_ids is None else []
        expected_sids_js = json.dumps(expected_sids) if expected_sids else "null"
        expected_launch_ids_js = json.dumps(expected_launch_ids) if expected_launch_ids else "null"
        setup_sids_js = json.dumps(setup_sids) if setup_sids else "null"
        expected_count_js = str(expected_count) if expected_count is not None and expected_count > 0 else "null"

        # Merge gVisor runtime events and paginated facts from viewer.py (:8798) into evidence.db
        merge_script = f"""
set -e
/usr/local/bin/node --disable-warning=ExperimentalWarning --input-type=module <<'EOF'
import {{ readFileSync }} from 'node:fs';
import {{ openEvidenceStore }} from '/opt/raytrace-src/proxy/evidence-store.mjs';
import {{ exportSandboxEvidence }} from '/opt/raytrace-src/proxy/microvm-export.mjs';
import {{ viewerTokenFor }} from '/opt/raytrace-src/proxy/request-policy.mjs';

const apiToken = readFileSync('/var/lib/raytace/data/api-token', 'utf8').trim();
const vToken = viewerTokenFor(apiToken);
const db = openEvidenceStore('/var/lib/raytace/data/evidence.db');

const status = await exportSandboxEvidence({{
  db,
  viewerBase: 'http://127.0.0.1:8798',
  bridgeBase: 'http://127.0.0.1:8799',
  transcriptsDir: '/var/lib/raytace/data/claude-code',
  agentHomes: {agent_homes_json},
  workspaceSlug: {workspace_slug!r},
  expectedSessionIds: {expected_sids_js},
  watchEndIds: {watch_end_ids},
  expectedSessionCount: {expected_count_js},
  expectedLaunchIds: {expected_launch_ids_js},
  setupSessionIds: {setup_sids_js},
  sessionStartedAfterMs: {session_started_ms},
  requireTranscripts: {'true' if req_tx else 'false'},
  requireClosedTurns: {'true' if req_closed else 'false'},
  finalizeWaitMs: {max(0, int(finalize_wait_ms))},
  sourceTimeoutMs: {math.ceil(collect_timeout_seconds * 1000)},
  fetchImpl: (url, init = {{}}) => {{
    const headers = String(url).startsWith('http://127.0.0.1:8798')
      ? {{ ...(init.headers || {{}}), authorization: `Bearer ${{vToken}}` }}
      : init.headers;
    return fetch(url, {{ ...init, ...(headers ? {{ headers }} : {{}}) }});
  }},
  containerId: {self.container_id!r},
  projectId: {self.raytrace_sid!r},
  sessionName: {f'{self.transport.provider}-{self.session_id[:6]}'!r},
}});
console.log('EXPORT_STATUS:', JSON.stringify(status));
console.log('MERGED_STATS:', JSON.stringify(db.stats()));
db.close();
EOF

python3 - <<'PY'
import json, os, sqlite3
os.umask(0o077)
def last_id(db, table):
    try:
        return db.execute(f'SELECT COALESCE(MAX(id), 0) FROM {{table}} WHERE container_id = ?', ({self.container_id!r},)).fetchone()[0]
    except sqlite3.OperationalError:
        return None
for src_p, dst_p in (
    ('/var/lib/raytace/data/evidence.db', {tmp_ev!r}),
    ('{DB_PATH}', {tmp_rt!r}),
):
    src = sqlite3.connect(src_p)
    dst = sqlite3.connect(dst_p)
    src.backup(dst)
    if dst_p == {tmp_rt!r}:
        print('COPY_STATUS:', json.dumps({{'events_max_id': last_id(dst, 'runtime_events'), 'facts_max_id': last_id(dst, 'facts')}}))
    dst.close()
    src.close()
    os.chmod(dst_p, 0o600)
PY
"""
        files = {
            "evidence_db": out / "evidence.db",
            "runtime_db": out / "runtime.db",
        }
        # Longer than everything the script itself waits for: two sources, the bridge
        # check (10 s), unfinished transcripts, and the copies (30 s).
        merge_timeout = max(120, math.ceil(2 * collect_timeout_seconds + 10 + max(0, finalize_wait_ms) / 1000 + 30))
        try:
            res = self.transport.run_host(merge_script, as_root=True, timeout=merge_timeout)
            if res.exit_code != 0:
                raise RuntimeError(f"pull_evidence_db merge failed (rc={res.exit_code}):\n{res.stdout}\n{res.stderr}")
            reports = [line.partition(":")[2] for line in res.stdout.splitlines() if line.startswith("EXPORT_STATUS:")]
            if len(reports) != 1:
                raise RuntimeError("Expected one EXPORT_STATUS record from the evidence merge")
            try:
                status = json.loads(reports[0])
            except json.JSONDecodeError as exc:
                raise RuntimeError("Malformed EXPORT_STATUS from the evidence merge") from exc
            if not isinstance(status, dict) or not isinstance(status.get("complete"), bool):
                raise RuntimeError("Invalid EXPORT_STATUS completion flag")
            if unresolved_launches:
                tx_info = status.get("transcripts") if isinstance(status.get("transcripts"), dict) else {}
                usable_tx = tx_info.get("usable")
                missing_list = tx_info.get("missing_sessions") if isinstance(tx_info.get("missing_sessions"), list) else []
                missing_cnt = tx_info.get("missing_session_count", 0)
                reconciled_lids = tx_info.get("reconciled_launch_ids")
                launch_ids_ok = False
                if isinstance(reconciled_lids, list):
                    reconciled_set = {str(lid) for lid in reconciled_lids if isinstance(lid, str) and lid}
                    launch_ids_ok = all(
                        bool(r.get("launch_id")) and r["launch_id"] in reconciled_set
                        for r in unresolved_launches
                    )
                reconciled = (
                    isinstance(usable_tx, int)
                    and expected_count is not None
                    and usable_tx >= expected_count
                    and len(missing_list) == 0
                    and (not isinstance(missing_cnt, int) or missing_cnt == 0)
                    and launch_ids_ok
                )
                status["claude_launches"] = {
                    "total": expected_count,
                    "resolved_session_ids": expected_sids,
                    "unresolved_count": len(unresolved_launches),
                    "unresolved_launches": [
                        {
                            "launch_index": r["launch_index"],
                            "launch_id": r.get("launch_id"),
                            "call_id": r["call_id"],
                            "status": r["status"],
                        }
                        for r in unresolved_launches
                    ],
                    "reconciled": reconciled,
                }
                if not reconciled:
                    status["complete"] = False
                    reasons = status.get("incomplete_reasons")
                    if not isinstance(reasons, list):
                        reasons = []
                        status["incomplete_reasons"] = reasons
                    if "unresolved_claude_sessions" not in reasons:
                        reasons.append("unresolved_claude_sessions")
            _check_runtime_copy(status, res.stdout)
            self.last_export_status = status
            print(res.stdout.strip(), flush=True)

            # Both read before either is written: a lost connection must not leave a new file beside an old one.
            evidence_bytes, runtime_bytes = self.transport.read_bytes(tmp_ev), self.transport.read_bytes(tmp_rt)
            self._write_private_file(files["evidence_db"], evidence_bytes)
            self._write_private_file(files["runtime_db"], runtime_bytes)
            if include_secrets:
                files["sandboxes_json"] = out / "sandboxes.json"
                files["api_token"] = out / "api-token"
                self._write_private_file(files["sandboxes_json"], self.transport.read_bytes("/var/lib/raytace/data/sandboxes.json"))
                self._write_private_file(files["api_token"], self.transport.read_bytes("/var/lib/raytace/data/api-token"))
        finally:
            try:
                self.transport.run_host(
                    f"rm -f {shlex.quote(tmp_ev)} {shlex.quote(tmp_rt)}",
                    as_root=True,
                    timeout=15,
                )
            except Exception:
                pass
        if not status["complete"]:
            raise IncompleteEvidenceError(status, files)
        return files

    def run_claude(
        self,
        prompt: str,
        *,
        call_id: str | None = None,
        env: dict[str, str] | None = None,
        model: str | None = None,
        effort: str | None = None,
        max_turns: int = 10,
        timeout: int = 240,
        record_dashboard: bool = False,
        permission_mode: str | None = None,
        allowed_tools: Iterable[str] | None = None,
        disallowed_tools: Iterable[str] | None = None,
        dangerously_skip_permissions: bool = False,
    ) -> ExecResult:
        """Run a real Claude Code prompt inside the recorded gVisor container as non-root uid 1000.

        Without an explicit call_id, the Claude root carries only the session ID.
        The returned default call_id is a receipt, not process identity. An explicit
        call_id marks the root even when dashboard capture is enabled; individual
        tools can still supply their own runtime call IDs.
        Capture never expands caller permissions: bypass requires explicit per-invocation
        opt-in and never persists across subsequent calls.
        """
        if effort is not None:
            clean_effort = str(effort).strip().lower()
            if clean_effort not in ("low", "medium", "high", "max"):
                raise ValueError(f"Unsupported Claude effort level: {effort!r}")
            env_effort = (env or {}).get("CLAUDE_CODE_EFFORT_LEVEL")
            if env_effort is not None and str(env_effort).strip().lower() != clean_effort:
                raise ValueError(
                    f"Conflicting Claude effort settings: effort={effort!r} vs CLAUDE_CODE_EFFORT_LEVEL={env_effort!r}"
                )
            effort = clean_effort
        self.ensure_claude()
        if record_dashboard:
            self.enable_dashboard_capture()
        launch_rec: dict[str, Any] | None = None
        launch_id: str | None = None
        if self._dashboard_enabled:
            target_home = (env or {}).get("HOME") or self.host_home
            if posixpath.normpath(target_home) != posixpath.normpath(self.host_home):
                self.prepare_agent_home(target_home, verify_in_guest=True)
            self._snapshot_pre_launch_setup_transcripts()
            launch_id = f"rtlaunch-{uuid.uuid4().hex}"
            with self._setup_lock:
                self._claude_runs += 1
                launch_rec = {
                    "launch_index": self._claude_runs,
                    "launch_id": launch_id,
                    "call_id": call_id or "claude_run",
                    "home": posixpath.normpath(target_home),
                    "session_id": None,
                    "status": "running",
                }
                self._claude_launches.append(launch_rec)
        use_bypass = bool(dangerously_skip_permissions or permission_mode == "bypassPermissions")
        # All agents in this VM share managed-settings.json, even during overlapping runs.
        # Pass the caller's policy only to the process being launched.
        args = [
            "claude",
            "-p",
            prompt,
            "--output-format",
            "json",
            "--max-turns",
            str(max_turns),
        ]
        if use_bypass:
            args.append("--dangerously-skip-permissions")
        elif permission_mode:
            args.extend(["--permission-mode", permission_mode])
        if allowed_tools:
            args.extend(["--allowedTools", ",".join(allowed_tools)])
        if disallowed_tools:
            args.extend(["--disallowedTools", ",".join(disallowed_tools)])
        if model:
            args.extend(["--model", model])
        if effort:
            args.extend(["--effort", effort])
        cmd = " ".join(shlex.quote(a) for a in args)
        try:
            res = self._exec(
                cmd,
                session_only=not bool(call_id),
                call_id=call_id or "claude_run",
                env=env,
                user="1000:1000",
                timeout=timeout,
                launch_id=launch_id,
                detach_stdio=True,
            )
        except Exception:
            if launch_rec is not None:
                with self._setup_lock:
                    launch_rec["status"] = "failed"
            raise
        stdout = getattr(res, "stdout", None)
        resolved_sid: str | None = None
        if self._dashboard_enabled and isinstance(stdout, str) and stdout:
            try:
                parsed = json.loads(stdout)
                if isinstance(parsed, dict) and isinstance(parsed.get("session_id"), str) and parsed["session_id"].strip():
                    resolved_sid = parsed["session_id"].strip()
            except (ValueError, TypeError):
                pass
        if launch_rec is not None:
            with self._setup_lock:
                if resolved_sid:
                    launch_rec["session_id"] = resolved_sid
                    launch_rec["status"] = "resolved"
                    self._expected_claude_session_ids.add(resolved_sid)
                else:
                    launch_rec["status"] = "unresolved_session_id"
        return res

    def write_workspace_file(self, rel_path: str, content: str | bytes) -> None:
        """Write a file into the sandbox workspace (outside gVisor, e.g. seeding project files)."""
        if not self._bootstrapped:
            self.start()
        clean = posixpath.normpath(rel_path.lstrip("/"))
        if clean in (".", "..") or clean.startswith("../"):
            raise ValueError(f"path must name a file inside the workspace: {rel_path!r}")
        full = f"{self.host_workspace}/{clean}"
        data = content.encode("utf-8") if isinstance(content, str) else content
        stage = f"/tmp/raytrace-seed-{uuid.uuid4().hex}"
        try:
            self.transport.write_bytes(stage, data)
            res = self.transport.run_host(
                f"python3 -c {shlex.quote(_INSTALL_SEEDED_FILE)} {stage} {shlex.quote(full)} 1000 1000",
                as_root=True, timeout=30,
            )
            if res.exit_code != 0:
                raise RuntimeError(f"failed to install file and set ownership of {full}: {res.stderr}")
        finally:
            self.transport.run_host(f"rm -f -- {stage}", as_root=True, timeout=30)

    def read_workspace_file(self, rel_path: str) -> bytes:
        clean = rel_path.lstrip("/")
        return self.transport.read_bytes(f"{self.host_workspace}/{clean}")

    def collector_healthy(self) -> bool:
        res = self.transport.run_host(
            f"test -S {SOCKET_PATH} && test -f /var/lib/raytace/collector.pid && kill -0 $(cat /var/lib/raytace/collector.pid) 2>/dev/null",
            as_root=True,
            timeout=15,
        )
        return res.exit_code == 0

    def collect_evidence(self, *, settle_seconds: float = 0.8) -> EvidenceBundle:
        """Flush collector batches, snapshot runtime.db off the VM, and return an EvidenceBundle."""
        if settle_seconds > 0:
            time.sleep(settle_seconds)
        healthy = self.collector_healthy()
        # Use sqlite3 online backup so WAL writes are cleanly checkpointed into one file
        snap_path = f"/tmp/raytrace-snap-{self.session_id}.db"
        snap_script = f"""
python3 - <<'PY'
import sqlite3
src = sqlite3.connect('{DB_PATH}')
dst = sqlite3.connect('{snap_path}')
src.backup(dst)
dst.close()
src.close()
PY
"""
        res = self.transport.run_host(snap_script, as_root=True, timeout=30)
        if res.exit_code != 0:
            raise RuntimeError(f"Failed snapshotting runtime.db: {res.stderr}")
        db_bytes = self.transport.read_bytes(snap_path)
        # Close the temporary file before passing its path to sqlite3.connect()
        # so Windows does not fail with an exclusive file-lock error.
        tmp_path: str | None = None
        try:
            with tempfile.NamedTemporaryFile(suffix=".db", delete=False) as tmp:
                tmp_path = tmp.name
                tmp.write(db_bytes)
            return parse_runtime_db(
                tmp_path,
                provider=self.transport.provider,
                sandbox_id=self.transport.sandbox_id,
                session_id=self.session_id,
                container_id=self.container_id,
                assurance_level=self.assurance_level,
                collector_healthy=healthy,
            )
        finally:
            if tmp_path is not None:
                try:
                    os.unlink(tmp_path)
                except FileNotFoundError:
                    pass

    def post_evidence(self, bundle: EvidenceBundle, ingest_url: str, token: str) -> dict:
        """Ship a signed EvidenceBundle off-sandbox to a RayTrace ingest endpoint."""
        req = urllib.request.Request(
            ingest_url,
            method="POST",
            data=bundle.to_json(indent=0).encode("utf-8"),
            headers={
                "content-type": "application/json",
                "authorization": f"Bearer {token}",
                "x-raytrace-bundle-sha256": bundle.bundle_sha256,
            },
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8") or "{}")

    def stop(self) -> None:
        """Stop the gVisor container (collector stays readable until sandbox teardown)."""
        if not self._bootstrapped:
            return
        self.transport.run_host(
            f"/usr/local/bin/runsc --root={RUNSC_ROOT} delete --force {shlex.quote(self.container_id)} 2>/dev/null || true",
            as_root=True,
            timeout=30,
        )
