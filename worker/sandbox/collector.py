"""External gVisor SecCheck v1 collector. Python stdlib only; never mount into guests.

Wire/schema references: google/gvisor pkg/sentry/seccheck/{points,sinks/remote}.
Only selected fields are decoded; unknown event payloads are retained as base64.
The bounded protobuf reader handles wire types, not arbitrary recursive schemas.

Two kinds of event leave here. Process events (exec, clone, exit) are written
to runtime_events as they always were, now a batch at a time. File and network
calls are far too many to keep: each goes to the engine (engine.py), which
keeps what matters of it as a fact and counts the rest, and is never written.
"""
import argparse
import base64
from datetime import datetime
import ipaddress
import json
import os
import platform
import queue
import re
import socket
import sqlite3
import struct
import subprocess
import threading
import time
import uuid

try:
    import engine as facts_engine
except Exception as problem:  # a host without the engine still records processes
    facts_engine = None
    print(f'RayTrace collector: no fact engine ({problem}); recording processes only', flush=True)

MAX_PACKET = 1024 * 1024

# The ONLY environment variables ever read off a traced process. `envv` is
# requested on the execve points (see setup.py) purely to carry these two
# markers, which turn tool-call correlation from a text-similarity guess into
# an exact join. Everything else in the environment block -- API keys, tokens,
# database passwords -- is dropped here, before any write, and the raw packet
# is withheld for events that carried one (see decode). Never widen this list.
MARKER_KEYS = ('RAYTRACE_CALL_ID', 'RAYTRACE_SESSION')
# Loader/runtime injection variables that alter what a root-owned binary executes.
# Only their non-empty presence is flagged (boolean); values are never stored.
ENV_INJECT_KEYS = frozenset(('NODE_OPTIONS', 'LD_PRELOAD', 'LD_AUDIT'))


def markers(entries):
    """Pick the allowlisted markers out of a raw `envv` list. Returns {} when
    none are present, and never retains a variable outside MARKER_KEYS."""
    found = {}
    for entry in entries:
        name, separator, value = string(entry).partition('=')
        if separator and name in MARKER_KEYS and len(value) <= 256:
            found[name] = value
    return found


def has_env_injection(entries):
    """True when any loader/runtime injection variable is non-empty in `envv`."""
    for entry in entries:
        name, separator, value = string(entry).partition('=')
        if separator and name in ENV_INJECT_KEYS and value:
            return True
    return False


def fields(data):
    result = {}
    pos = 0

    def varint():
        nonlocal pos
        value = 0
        for shift in range(0, 70, 7):
            if pos >= len(data):
                raise ValueError('truncated varint')
            byte = data[pos]
            pos += 1
            if shift == 63 and byte > 1:
                raise ValueError('varint overflow')
            value |= (byte & 127) << shift
            if byte < 128:
                return value
        raise ValueError('invalid varint')

    while pos < len(data):
        tag = varint()
        number, wire = tag >> 3, tag & 7
        if not number:
            raise ValueError('invalid field zero')
        if wire == 0:
            value = varint()
        elif wire in (1, 2, 5):
            size = varint() if wire == 2 else (8 if wire == 1 else 4)
            if pos + size > len(data):
                raise ValueError('truncated field')
            value = data[pos:pos + size]
            pos += size
        else:
            raise ValueError('unsupported wire type')
        result.setdefault(number, []).append(value)
    return result


def one(data, key, default=0):
    return data.get(key, [default])[-1]


def string(value):
    if not isinstance(value, bytes):
        raise ValueError('expected string field')
    return value.decode('utf-8', errors='replace')


def signed(value):
    return value - (1 << 64) if value >= (1 << 63) else value


def result_of(data):
    """A syscall's result on its exit point; nothing on an enter point. gVisor
    reports a failure in `errno` and leaves the result zero, so errno alone
    says whether a call succeeded."""
    if 2 not in data:
        return {}
    status = fields(one(data, 2, b''))
    return {'result': signed(one(status, 1)), 'errno': abs(signed(one(status, 2)))}


def address(raw):
    """A socket address as the program passed it (Linux's struct sockaddr): an
    IP address and port, never a host name."""
    family = struct.unpack_from('<H', raw)[0] if len(raw) >= 2 else None
    if family == 2 and len(raw) >= 8:
        return {'family': 'inet', 'ip': str(ipaddress.IPv4Address(raw[4:8])), 'port': struct.unpack_from('>H', raw, 2)[0]}
    if family == 10 and len(raw) >= 24:
        found = ipaddress.IPv6Address(raw[8:24])
        return {'family': 'inet', 'ip': str(found.ipv4_mapped or found), 'port': struct.unpack_from('>H', raw, 2)[0]}
    if family == 1:
        return {'family': 'unix', 'path': raw[2:].split(b'\0')[0].decode('utf-8', errors='replace')[:200]}
    return {'family': 'other' if family is not None else 'unknown'}


def decode(packet):
    if len(packet) < 8 or len(packet) > MAX_PACKET:
        raise ValueError('invalid packet size')
    size, kind, dropped = struct.unpack_from('<HHI', packet)
    if size < 8 or size > len(packet):
        raise ValueError('invalid header size')
    data = fields(packet[size:])
    context = fields(one(data, 1, b''))
    carried_env = False
    event = {
        'source': 'gvisor_seccheck', 'message_type': kind,
        'dropped_count': dropped, 'timestamp_ns': str(one(context, 1)),
        'container_id': string(one(context, 6, b'')),
        'pid': one(context, 4), 'tid': one(context, 2),
        'process_start_ns': str(one(context, 5)),
        'ppid': one(context, 10), 'cwd': string(one(context, 8, b'')),
        'process_name': string(one(context, 9, b'')),
        'kind': 'runtime_event',
    }
    if kind == 3:
        event.update(kind='exec_succeeded', executable=string(one(data, 2, b'')),
                     argv=[string(v) for v in data.get(3, [])])
        # Field 4 is `envv` on sentry/execve. Unlike the syscall points this is
        # NOT opt-in -- the Sentry has always sent it, so every raw packet kept
        # here carried the process's entire environment (keys, tokens,
        # passwords) into the database. Same treatment as the syscall points:
        # keep the allowlisted markers, withhold the raw bytes.
        if 4 in data:
            carried_env = True
            found = markers(data[4])
            if found:
                event['markers'] = found
            if has_env_injection(data[4]):
                event['env_inject'] = True
    elif kind == 11:
        event.update(kind='exec_attempt', executable=string(one(data, 6, b'')),
                     argv=[string(v) for v in data.get(7, [])])
        # Field 8 is `envv`, requested only for the markers (see MARKER_KEYS).
        # `carried_env` records that an environment block was present so the
        # raw packet can be withheld below -- the markers themselves are safe
        # to keep, the block they arrived in is not.
        if 8 in data:
            carried_env = True
            found = markers(data[8])
            if found:
                event['markers'] = found
            if has_env_injection(data[8]):
                event['env_inject'] = True
        if 2 in data:
            status = fields(one(data, 2))
            errno = one(status, 2)
            event.update(kind='exec_failed' if errno else 'exec_syscall_return',
                         errno=errno, result=signed(one(status, 1)))
    elif kind == 2:
        event.update(kind='clone', child_pid=one(data, 4), child_tid=one(data, 3),
                     child_start_ns=str(one(data, 5)))
    elif kind in (4, 5):
        status = one(data, 2)
        event.update(kind='process_exit' if kind == 4 else 'thread_exit',
                     wait_status=status,
                     exit_code=(status >> 8) & 255 if status & 127 == 0 else None,
                     signal=status & 127 if status & 127 else None)
    elif kind == 6:
        status = fields(one(data, 2, b''))
        # A call gVisor has no typed point for: its number and six integers.
        # A path argument is a pointer into the program's memory, so the
        # integers name no file.
        event.update(kind='syscall_return' if 2 in data else 'syscall_enter',
                     sysno=one(data, 4), result=signed(one(status, 1)), errno=one(status, 2),
                     args=[one(data, number) for number in range(5, 11)])
    elif kind == 7:
        # open, openat and creat. `dirfd` is what a relative path is relative
        # to (-100: the working directory), `fd_path` that folder's path.
        event.update(kind='open', sysno=one(data, 3), dirfd=signed(one(data, 4)), fd_path=string(one(data, 5, b'')),
                     pathname=string(one(data, 6, b'')), flags=one(data, 7), mode=one(data, 8), **result_of(data))
    elif kind == 10:
        event.update(kind='connect', sysno=one(data, 3), **address(one(data, 6, b'')), **result_of(data))
    elif kind == 37:
        event.update(kind='listen', sysno=one(data, 3), backlog=one(data, 6), **address(one(data, 7, b'')), **result_of(data))
    elif kind in (14, 15):
        # setuid/setgid carry one id; setresuid/setresgid the real, effective and saved ones.
        event.update(kind='setid', sysno=one(data, 3), ids=[one(data, number) for number in ((4,) if kind == 14 else (4, 5, 6))],
                     **result_of(data))
    else:
        event['payload_base64'] = base64.b64encode(packet[size:]).decode('ascii')
    if carried_env:
        event['raw_withheld'] = 'envv'
    return event


def with_raw(event, packet):
    """The event with its original packet, for the ones that are stored.
    Preserves original evidence for decoder corrections and schema upgrades.
    This may contain sensitive argv; the DB must stay outside the workload.
    Withheld entirely when the packet carried an environment block: the
    decoded event keeps only the allowlisted markers, and storing the raw
    bytes would put every other variable -- keys, tokens, passwords -- back
    into the database through the side door."""
    if 'raw_withheld' not in event:
        event['raw_packet_base64'] = base64.b64encode(packet).decode('ascii')
    return event


class ExecAttempts:
    """Tells a failed exec from the events around it, one sandbox at a time.

    gVisor never reports that an exec failed for want of a program. Its execve
    returns 0 at once and loads the program afterwards (kernel/task_exec.go),
    so the call's exit point says errno 0 whether the file was there or not,
    and a missing or non-executable file only shows as what does not follow:
    no `exec_succeeded` (sentry/execve) for that process. So an attempt is
    held until the process says which it was:

        exec_succeeded   the attempt, and any before it with the same
                         arguments (a shell trying each folder of PATH), led
                         to a program: nothing failed
        another attempt  with other arguments: the held ones failed
        process_exit     the held ones failed

    A failure found this way is an `exec_failed` event with no errno (gVisor
    gave none) and `inferred` saying why. The folders of one PATH search are
    one failure, listed in `tried`, not one each. An attempt still held when
    the stream ends is dropped: nothing says how it went."""
    LIMIT = 20_000

    def __init__(self):
        self.held = {}   # pid -> [the attempts since its last program started]

    def see(self, event):
        """The failed execs this event settles, as events to record."""
        kind, pid = event.get('kind'), event.get('pid')
        if kind == 'exec_attempt':
            held = self.held.get(pid)
            failed = self.failures(self.held.pop(pid)) if held and held[-1].get('argv') != event.get('argv') else []
            if len(self.held) >= self.LIMIT:   # exits that never arrived
                self.held.clear()
            self.held.setdefault(pid, []).append(event)
            return failed
        if kind == 'exec_failed':
            # gVisor did report this one (a bad pointer, a path too long): it is recorded as it came.
            held = self.held.get(pid)
            if held:
                held.pop()
                if not held:
                    del self.held[pid]
            return []
        if kind == 'exec_succeeded':
            self.held.pop(pid, None)
            return []
        if kind == 'process_exit':
            return self.failures(self.held.pop(pid, []))
        return []

    @staticmethod
    def failures(attempts):
        found = []
        for attempt in attempts:
            if found and found[-1].get('argv') == attempt.get('argv'):
                if len(found[-1]['tried']) < 32:
                    found[-1]['tried'].append(attempt.get('executable'))
                continue
            found.append({**attempt, 'kind': 'exec_failed', 'errno': None, 'tried': [attempt.get('executable')],
                          'inferred': 'no program started after this exec attempt; gVisor reports no errno for it'})
        return found


def init_db(path):
    db = sqlite3.connect(path, timeout=10)
    if facts_engine:
        facts_engine.use_wal(db)
    else:
        db.execute('PRAGMA journal_mode=WAL')
    db.execute('''CREATE TABLE IF NOT EXISTS runtime_events (
      id INTEGER PRIMARY KEY, connection TEXT NOT NULL, received_ms INTEGER NOT NULL,
      container_id TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL)''')
    db.execute('CREATE INDEX IF NOT EXISTS runtime_container ON runtime_events(container_id,id)')
    db.execute("CREATE TABLE IF NOT EXISTS collector_state (id INTEGER PRIMARY KEY CHECK(id=1), instance_id TEXT NOT NULL, heartbeat_ms INTEGER NOT NULL)")
    db.execute("""CREATE TABLE IF NOT EXISTS capture_streams (
      id TEXT PRIMARY KEY, collector_id TEXT NOT NULL, container_id TEXT NOT NULL,
      started_ms INTEGER NOT NULL, ended_ms INTEGER, heartbeat_ms INTEGER NOT NULL,
      dropped INTEGER NOT NULL DEFAULT 0, errors INTEGER NOT NULL DEFAULT 0,
      capabilities_json TEXT NOT NULL)""")
    db.execute('CREATE INDEX IF NOT EXISTS capture_stream_container ON capture_streams(container_id,started_ms)')
    db.commit()
    return db


def started_ms(stamp):
    """Docker's StartedAt (RFC 3339, UTC, nanoseconds) as epoch ms; 0 when unreadable."""
    try:
        return int(datetime.fromisoformat(str(stamp)[:19] + '+00:00').timestamp() * 1000)
    except ValueError:
        return 0


def exhausted(container, at):
    """Whose memory ran out when the kernel ended this sandbox: 'sandbox', its own
    limit; 'machine', the VM or host every sandbox shares, with this one still
    within its limit; None when the kernel log does not say. Docker's OOMKilled
    is true for both."""
    try:
        log = subprocess.run(['journalctl', '-k', '-o', 'cat', '--no-pager', '--since', f'@{at // 1000 - 60}'],
                             capture_output=True, text=True, timeout=5).stdout
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    ended = [line for line in log.splitlines() if line.startswith('oom-kill:') and re.search(rf',task_memcg=[^,]*{container}', line)]
    if not ended:
        return None
    return 'machine' if ',global_oom,' in ended[-1] else 'sandbox' if 'CONSTRAINT_MEMCG' in ended[-1] else None


def out_of_memory(container, at, wait=5.0):
    """What a sandbox that was ended for want of memory was allowed, in bytes;
    None when it ended any other way, or Docker cannot say. `at` is when
    its stream closed (epoch ms).

    Under gVisor the memory limit covers the whole sandbox, so going over it
    ends every process at once and gVisor reports no exit for any of them: all
    the recorder sees is its stream closing, as for a stop. An exit code of 137
    does not tell them apart (a stop gives it too); Docker's OOMKilled does, but
    only until the sandbox starts again, so it is read as the stream closes.
    Docker can learn of the end a moment after the stream does, hence `wait`."""
    if not re.fullmatch(r'[a-f0-9]{64}', container):
        return None
    deadline = time.monotonic() + wait
    while True:
        try:
            shown = subprocess.run(['docker', 'inspect', '--type=container', '--format', '{{json .State}}\n{{.HostConfig.Memory}}', container],
                                   capture_output=True, text=True, timeout=5)
            if shown.returncode:
                return None   # removed, not stopped
            state, limit = shown.stdout.strip().split('\n')
            state = json.loads(state)
            if not state.get('Running'):
                return int(limit) if state.get('OOMKilled') else None
            if started_ms(state.get('StartedAt')) >= at:
                return None   # started again already, which cleared it
        except (OSError, ValueError, subprocess.SubprocessError):
            return None
        if time.monotonic() >= deadline:
            return None
        time.sleep(0.2)


# Made by the CLI in its own VM: every sandbox here is one person's. How many run
# side by side is recorded only then. On a host shared by several customers it
# would tell each of them about the others.
ONE_OWNER = '/etc/raytace/one-owner'
# What sandboxes can still write to the disk they share. Below FULL a command's
# write is about to fail; it counts as over once there is ROOM again.
DISK = '/var/lib/docker'
FULL, ROOM = 16 * 1024 ** 2, 64 * 1024 ** 2
MACHINES = {'aarch64': 'arm64', 'x86_64': 'amd64'}


def answer(*command):
    """What a command printed, or None when it failed."""
    try:
        done = subprocess.run(command, capture_output=True, text=True, timeout=5)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    return done.stdout.strip() if done.returncode == 0 else None


def environment(container):
    """What a sandbox really runs in, read back rather than taken from what was
    asked for: its limits and image, and the machine it shares with the others.
    None for whatever cannot be read."""
    limits, image = {}, None
    shown = answer('docker', 'inspect', '--type=container', '--format', '{{json .HostConfig}}\n{{.Image}}', container) \
        if re.fullmatch(r'[a-f0-9]{64}', container) else None
    if shown:
        try:
            config, image = shown.split('\n')
            limits = json.loads(config)
        except ValueError:
            limits, image = {}, None
    runtime = limits.get('Runtime')
    gvisor = runtime == 'raytace-gvisor'
    version = re.match(r'runsc version (\S+)', answer('/usr/local/bin/runsc', '--version') or '') if gvisor else None
    try:
        with open('/proc/meminfo') as file:
            memory = int(re.search(r'^MemTotal:\s+(\d+) kB', file.read(), re.M)[1]) // 1024
    except (OSError, TypeError):
        memory = None
    return {'sandbox_cpus': (limits.get('NanoCpus') or 0) / 1e9 or None,
            'sandbox_memory_mib': (limits.get('Memory') or 0) // 1024 ** 2 or None,
            'vm_cpus': os.cpu_count(), 'vm_memory_mib': memory,
            'architecture': MACHINES.get(platform.machine(), platform.machine()),
            'runtime': 'gvisor' if gvisor else runtime, 'runtime_version': version[1] if version else None,
            'image_id': image}


class Environments(threading.Thread):
    """Records each sandbox's environment as it starts, and again for every
    running one when another starts or ends: a run is slowed by what ran beside
    it at any time, not only at its launch. Also records when the disk they
    share filled up, and when there was room again. On a thread of its own, one
    change after another: Docker's answers must not hold up reading from gVisor."""
    def __init__(self, writer):
        super().__init__(daemon=True)
        self.writer = writer
        self.changes = queue.SimpleQueue()
        self.live = {}      # connection -> (container, its environment)
        self.ended = set()  # containers Docker may still call running for a moment
        self.full = set()   # connections told that the disk is full

    def started(self, connection, container):
        self.changes.put((True, connection, container, int(time.time() * 1000)))

    def stopped(self, connection, container):
        self.changes.put((False, connection, container, int(time.time() * 1000)))

    def together(self):
        """How many sandboxes run now, or None when that is not known or not
        ours to say. Docker also knows those whose recording was cut off."""
        if not os.path.exists(ONE_OWNER):
            return None
        listed = answer('docker', 'ps', '--quiet', '--no-trunc', '--filter', 'label=io.raytace.project')
        if listed is None:
            return None
        return len((set(listed.split()) - self.ended) | {container for container, _ in self.live.values()})

    def change(self, started, connection, container, at):
        if started:
            self.ended.discard(container)
            self.live[connection] = (container, environment(container))
        else:
            self.live.pop(connection, None)
            self.full.discard(connection)
            if not any(container == other for other, _ in self.live.values()):
                self.ended.add(container)
        together = self.together()
        for other, (box, facts) in self.live.items():
            if other == connection or together is not None:
                self.writer.put(other, {'kind': 'sandbox_environment', 'container_id': box, **facts,
                                        'concurrent_sandboxes': together}, at)

    def disk(self, at):
        """Tells every running sandbox, once, that the disk is full, and once that
        it no longer is. Whichever filled it, all of them fail to write. Like
        together(), only where the sandboxes are one person's."""
        if not self.live or not os.path.exists(ONE_OWNER):
            return
        disk = os.statvfs(DISK)
        left = disk.f_bavail * disk.f_frsize
        full = left < (ROOM if self.full else FULL)
        for connection, (box, _) in self.live.items():
            if full != (connection in self.full):
                self.writer.put(connection, {'kind': 'sandbox_disk_full' if full else 'sandbox_disk_freed', 'container_id': box,
                                             'available_bytes': left, 'disk_bytes': disk.f_blocks * disk.f_frsize}, at)
        self.full = set(self.live) if full else set()

    def run(self):
        while True:
            try:
                change = self.changes.get(timeout=1)
            except queue.Empty:
                change = None
            try:
                if change:
                    self.change(*change)
                self.disk(int(time.time() * 1000))
            except Exception as error:   # evidence goes on without it
                print(f'RayTrace collector: sandbox environment not recorded ({error})', flush=True)


class Writer(threading.Thread):
    """Writes runtime_events a batch at a time: one commit for a quarter second
    of events, not one for each. A sandbox's thread only queues its row, so a
    slow disk never holds up reading from gVisor."""
    def __init__(self, database):
        super().__init__(daemon=True, name='raytace-writer')
        self.database = database
        self.rows = queue.SimpleQueue()
        self.instance_id = str(uuid.uuid4())
        self.last_heartbeat = None
        self.capabilities = {'processes': True, 'files': False, 'network': False}

    def put(self, connection, event, at=None):
        now = int(time.time() * 1000) if at is None else at
        event = {**event, 'source_instance_id': self.instance_id, 'source_connection_id': connection, 'received_ms': now}
        self.rows.put((connection, now, event.get('container_id', ''), event['kind'], json.dumps(event)))

    def write_batch(self, db, batch, now=None):
        """Events and health progress commit together; idle heartbeats add no event rows."""
        now = int(time.time() * 1000) if now is None else now
        wrote_heartbeat = False
        with db:
            for connection, received, container, kind, body in batch:
                db.execute('INSERT INTO runtime_events(connection,received_ms,container_id,kind,body) VALUES(?,?,?,?,?)',
                           (connection, received, container, kind, body))
                event = json.loads(body)
                db.execute("""INSERT INTO capture_streams VALUES(?,?,?,?,?,?,?,?,?)
                    ON CONFLICT(id) DO UPDATE SET
                    container_id=CASE WHEN excluded.container_id <> '' THEN excluded.container_id ELSE capture_streams.container_id END,
                    ended_ms=COALESCE(excluded.ended_ms,capture_streams.ended_ms),
                    heartbeat_ms=CASE WHEN excluded.ended_ms IS NOT NULL THEN excluded.ended_ms ELSE capture_streams.heartbeat_ms END,
                    dropped=capture_streams.dropped+excluded.dropped,
                    errors=capture_streams.errors+excluded.errors""",
                    (connection, self.instance_id, container, received,
                     received if kind == 'collector_disconnected' else None, received,
                     event.get('dropped_delta', 0) if kind == 'collection_gap' else 0,
                     1 if kind == 'collection_error' else 0, json.dumps(self.capabilities)))
                if container:
                    # The greeting precedes container identification. Bind only
                    # this connection's greeting once a real event names it.
                    db.execute("UPDATE runtime_events SET container_id=? WHERE connection=? AND container_id=''", (container, connection))
            if self.rows.empty() and (self.last_heartbeat is None or now-self.last_heartbeat>=5000):
                wrote_heartbeat = True
                db.execute('INSERT INTO collector_state VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET instance_id=excluded.instance_id,heartbeat_ms=excluded.heartbeat_ms', (self.instance_id, now))
                db.execute('UPDATE capture_streams SET heartbeat_ms=? WHERE collector_id=? AND ended_ms IS NULL', (now, self.instance_id))
        if wrote_heartbeat:
            self.last_heartbeat = now

    def close_orphaned_streams(self, db):
        """Ends the streams an earlier collector left open, at their last heartbeat.

        A connection records its own collector_disconnected when gVisor closes
        it, but that runs on a daemon thread: when the collector itself stops
        (a restart, an update, a crash) nothing is written, and the stream looks
        open forever. gVisor does not reconnect a running sandbox to the new
        collector, so recording has stopped until that sandbox restarts. Record
        the cut-out in the earlier collector's name, at the last moment it was
        known to be alive. Only safe once this collector holds the socket, so no
        other collector can still be writing. Returns the streams it closed."""
        with db:
            orphans = db.execute('SELECT id, collector_id, container_id, heartbeat_ms FROM capture_streams '
                                 'WHERE ended_ms IS NULL AND collector_id <> ?', (self.instance_id,)).fetchall()
            for connection, collector, container, heartbeat in orphans:
                db.execute('UPDATE capture_streams SET ended_ms=? WHERE id=?', (heartbeat, connection))
                if not container:
                    continue   # no event ever named its sandbox: nothing to tell a consumer
                gone = {'kind': 'collector_disconnected', 'container_id': container, 'coverage': 'not_certified',
                        'reason': 'collector stopped', 'source_instance_id': collector,
                        'source_connection_id': connection, 'received_ms': heartbeat}
                db.execute('INSERT INTO runtime_events(connection,received_ms,container_id,kind,body) VALUES(?,?,?,?,?)',
                           (connection, heartbeat, container, 'collector_disconnected', json.dumps(gone)))
        return [row[0] for row in orphans]

    def run(self):
        db = init_db(self.database)
        while True:
            try:
                for connection in self.close_orphaned_streams(db):
                    print(f'RayTrace collector: stream {connection} was left open by a stopped collector; ended it at its last heartbeat', flush=True)
                break
            except sqlite3.Error as error:
                print(f'RayTrace collector: earlier streams not closed ({error}); retrying', flush=True)
                time.sleep(1)
        while True:
            try:
                batch = [self.rows.get(timeout=5)]
            except queue.Empty:
                batch = []
            deadline = time.monotonic() + 0.25
            while batch and len(batch) < 200:
                try:
                    batch.append(self.rows.get(timeout=max(0.0, deadline - time.monotonic())))
                except queue.Empty:
                    break
            while True:
                try:
                    self.write_batch(db, batch)
                    break
                except sqlite3.Error as error:
                    print(f'RayTrace collector: runtime_events not written ({error}); retrying', flush=True)
                    time.sleep(1)


def serve(endpoint, database):
    os.umask(0o077)
    init_db(database).close()
    server = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    # Refuse to replace an existing socket: a second collector must not steal it.
    server.bind(endpoint)
    server.listen(32)
    slots = threading.BoundedSemaphore(64)
    writer = Writer(database)
    writer.start()
    environments = Environments(writer)
    environments.start()
    engine = None
    if facts_engine:
        try:
            engine = facts_engine.Engine(database)
            engine.start()
            writer.capabilities.update(files=True, network=True)
        except Exception as error:
            print(f'RayTrace collector: fact engine not started ({error}); recording processes only', flush=True)

    def taken(event):
        """Whether the engine took the event as its own: a file or network
        call, which is then not written. It sees process events too, to know
        which program and tool call a later call belongs to."""
        return bool(engine and engine.accept(event))

    def client(conn):
        connection = str(uuid.uuid4())
        container = ''
        def record(event):
            writer.put(connection, event)
        try:
            conn.settimeout(5)
            greeting, _, flags, _ = conn.recvmsg(4096)
            if flags & socket.MSG_TRUNC or one(fields(greeting), 1) != 1:
                raise ValueError('unsupported handshake')
            conn.sendall(b'\x08\x01')
            conn.settimeout(None)
            record({'kind': 'collector_connected', 'source': 'collector'})
            previous_dropped = 0
            previous_received = int(time.time()*1000)
            attempts = ExecAttempts()
            while True:
                packet, _, flags, _ = conn.recvmsg(MAX_PACKET)
                if not packet:
                    break
                if flags & socket.MSG_TRUNC:
                    raise ValueError('oversized event')
                event = decode(packet)
                if event['container_id']:
                    if not container:
                        environments.started(connection, event['container_id'])
                    container = event['container_id']
                if event['dropped_count'] != previous_dropped:
                    gap = {'kind': 'collection_gap', 'container_id': event['container_id'],
                           'gap_from_ms': previous_received, 'dropped_delta': (event['dropped_count'] - previous_dropped) % (1 << 32)}
                    record(gap)
                    taken(gap)
                    previous_dropped = event['dropped_count']
                previous_received = int(time.time()*1000)
                for failed in attempts.see(event):
                    record(failed)
                if not taken(event):
                    record(with_raw(event, packet))
        except Exception as error:
            record({'kind': 'collection_error', 'container_id': container, 'error': str(error)[:500]})
        finally:
            # EOF alone does not prove a complete trace; final dropped events
            # may never have been reported in a subsequent packet. Tagged with
            # the sandbox this connection carried (one per sandbox), so a
            # consumer can tell whose open processes will now never report an
            # exit; empty if no event ever arrived.
            at = int(time.time() * 1000)
            gone = {'kind': 'collector_disconnected', 'container_id': container, 'coverage': 'not_certified'}
            record(gone)
            taken(gone)
            conn.close()
            if container:
                environments.stopped(connection, container)
            # An event of its own, once Docker answers: holding the close back
            # for it could put the close after a restarted sandbox's first
            # events, and end processes that are still running. Timed as the close.
            limit = out_of_memory(container, at)
            if limit is not None:
                writer.put(connection, {'kind': 'sandbox_out_of_memory', 'container_id': container, 'memory_limit_bytes': limit,
                                        'exhausted': exhausted(container, at)}, at)
            slots.release()
    print('RayTrace collector ready: ' + endpoint, flush=True)
    try:
        while True:
            conn, _ = server.accept()
            if not slots.acquire(blocking=False):
                conn.close()
                continue
            threading.Thread(target=client, args=(conn,), daemon=True).start()
    finally:
        server.close()
        os.unlink(endpoint)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--socket', required=True)
    parser.add_argument('--database', required=True)
    opts = parser.parse_args()
    serve(opts.socket, opts.database)
