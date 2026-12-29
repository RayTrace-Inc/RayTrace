import json
import os
import sqlite3
import struct
import tempfile
import threading
import subprocess
import unittest
from unittest import mock
import collector
from collector import Writer, decode, fields, init_db


def vint(n):
    out = bytearray()
    while n > 127:
        out.append((n & 127) | 128)
        n >>= 7
    return bytes(out) + bytes([n])


def field(n, v):
    if isinstance(v, str):
        v = v.encode()
    return vint(n * 8 + 2) + vint(len(v)) + v if isinstance(v, bytes) else vint(n * 8) + vint(v)


def packet(kind, data, dropped=0):
    return struct.pack('<HHI', 8, kind, dropped) + data


class CollectorTests(unittest.TestCase):
    def test_success_has_actual_argv_and_identity(self):
        context = field(4, 12) + field(5, 1234567890123456789) + field(6, 'sandbox') + field(10, 1)
        event = decode(packet(3, field(1, context) + field(2, '/bin/ls') + field(3, 'ls') + field(3, '-la')))
        self.assertEqual(event['kind'], 'exec_succeeded')
        self.assertEqual(event['argv'], ['ls', '-la'])
        self.assertEqual(event['process_start_ns'], '1234567890123456789')
        self.assertEqual(event['container_id'], 'sandbox')

    def test_failed_exec_is_never_success(self):
        event = decode(packet(11, field(6, '/missing') + field(2, field(1, (1 << 64)-1) + field(2, 2))))
        self.assertEqual(event['kind'], 'exec_failed')
        self.assertEqual(event['errno'], 2)
        self.assertEqual(event['result'], -1)

    def test_attempt_and_exit(self):
        self.assertEqual(decode(packet(11, field(6, '/bin/ls')))['kind'], 'exec_attempt')
        self.assertEqual(decode(packet(4, field(2, 7 << 8)))['exit_code'], 7)
        self.assertEqual(decode(packet(4, field(2, 9)))['signal'], 9)

    def test_malformed_frames_are_rejected(self):
        for data in [b'', struct.pack('<HHI', 100, 3, 0), packet(3, b'\x12\xff'), packet(3, b'\x00')]:
            with self.assertRaises(ValueError):
                decode(data)

    def test_unknown_events_and_dropped_counter_are_preserved(self):
        event = decode(packet(999, field(7, 123), 9))
        self.assertEqual(event['dropped_count'], 9)
        self.assertIn('payload_base64', event)

    def test_env_injection_sets_boolean_flag_without_storing_values(self):
        context = field(4, 20) + field(5, 999) + field(6, 'sandbox') + field(10, 1)
        clean = decode(packet(3, field(1, context) + field(2, '/usr/local/bin/node') + field(3, 'node')
                              + field(4, 'HOME=/home/node') + field(4, 'NODE_OPTIONS=')))
        self.assertNotIn('env_inject', clean)
        injected = decode(packet(3, field(1, context) + field(2, '/usr/local/bin/node') + field(3, 'node')
                                 + field(4, 'NODE_OPTIONS=--require=/tmp/evil.js')
                                 + field(4, 'RAYTRACE_CALL_ID=call_1')))
        self.assertTrue(injected.get('env_inject'))
        self.assertEqual(injected.get('markers'), {'RAYTRACE_CALL_ID': 'call_1'})
        self.assertEqual(injected.get('raw_withheld'), 'envv')
        self.assertNotIn('evil.js', str(injected))



class OutOfMemoryTests(unittest.TestCase):
    BOX = 'c' * 64
    CLOSED = 1767225600500   # 2026-01-01T00:00:00.500Z

    def docker(self, *answers):
        shown = [subprocess.CompletedProcess([], 1, '', 'No such container') if a is None
                 else subprocess.CompletedProcess([], 0, json.dumps(a) + '\n536870912\n', '') for a in answers]
        patch = mock.patch.object(collector.subprocess, 'run', side_effect=shown)
        self.addCleanup(patch.stop)
        return patch.start()

    def ended(self, **state):
        return {'Running': False, 'ExitCode': 137, 'OOMKilled': False, 'StartedAt': '2025-12-31T23:00:00.123456789Z', **state}

    def test_dockers_word_gives_the_limit(self):
        self.docker(self.ended(OOMKilled=True))
        self.assertEqual(collector.out_of_memory(self.BOX, self.CLOSED), 536870912)

    def test_an_ordinary_stop_exits_137_too(self):
        self.docker(self.ended())
        self.assertIsNone(collector.out_of_memory(self.BOX, self.CLOSED))

    def test_docker_learning_of_it_late_is_waited_for(self):
        run = self.docker(self.ended(Running=True), self.ended(OOMKilled=True))
        with mock.patch.object(collector.time, 'sleep'):
            self.assertEqual(collector.out_of_memory(self.BOX, self.CLOSED), 536870912)
        self.assertEqual(run.call_count, 2)

    def test_a_sandbox_already_started_again_is_not_waited_for(self):
        run = self.docker(self.ended(Running=True, StartedAt='2026-01-01T00:00:02.000000001Z'))
        self.assertIsNone(collector.out_of_memory(self.BOX, self.CLOSED))
        self.assertEqual(run.call_count, 1)

    def test_one_that_never_stops_is_given_up_on(self):
        self.docker(self.ended(Running=True))
        self.assertIsNone(collector.out_of_memory(self.BOX, self.CLOSED, wait=0))

    def test_no_answer_is_no_claim(self):
        self.docker(None)
        self.assertIsNone(collector.out_of_memory(self.BOX, self.CLOSED))
        with mock.patch.object(collector.subprocess, 'run', side_effect=FileNotFoundError):
            self.assertIsNone(collector.out_of_memory(self.BOX, self.CLOSED))

    def test_only_a_container_id_reaches_docker(self):
        run = self.docker()
        for name in ('', 'sandbox', '--help', self.BOX + ' x'):
            self.assertIsNone(collector.out_of_memory(name, self.CLOSED))
        run.assert_not_called()

    def test_the_kernel_says_whose_memory_ran_out(self):
        # Lines a 6.8 kernel wrote for a real sandbox of each kind.
        scope = f'/system.slice/docker-{self.BOX}.scope'
        own = f'oom-kill:constraint=CONSTRAINT_MEMCG,nodemask=(null),cpuset=x,mems_allowed=0,oom_memcg={scope},task_memcg={scope},task=exe,pid=1,uid=0'
        vm = f'oom-kill:constraint=CONSTRAINT_NONE,nodemask=(null),cpuset=x,mems_allowed=0,global_oom,task_memcg={scope},task=exe,pid=1,uid=0'
        # Another process was ended while this sandbox was the one asking for memory.
        other = f'oom-kill:constraint=CONSTRAINT_NONE,nodemask=(null),cpuset=docker-{self.BOX}.scope,mems_allowed=0,global_oom,task_memcg=/user.slice,task=systemd,pid=2,uid=1'
        for lines, expected in (([own], 'sandbox'), ([other, vm], 'machine'), ([vm, own], 'sandbox'), ([other], None), ([], None)):
            shown = subprocess.CompletedProcess([], 0, '\n'.join(['Linux version', *lines]), '')
            with mock.patch.object(collector.subprocess, 'run', return_value=shown):
                self.assertEqual(collector.exhausted(self.BOX, self.CLOSED), expected, lines)
        with mock.patch.object(collector.subprocess, 'run', side_effect=FileNotFoundError):
            self.assertIsNone(collector.exhausted(self.BOX, self.CLOSED))

    def test_it_is_written_at_the_closes_time_without_reopening_the_stream(self):
        with tempfile.TemporaryDirectory() as folder:
            db = init_db(os.path.join(folder, 'runtime.db'))
            writer = Writer('unused')
            gone = {'kind': 'collector_disconnected', 'container_id': self.BOX}
            writer.put('conn', gone, self.CLOSED)
            writer.put('conn', {'kind': 'sandbox_out_of_memory', 'container_id': self.BOX, 'memory_limit_bytes': 1}, self.CLOSED)
            writer.write_batch(db, [writer.rows.get(), writer.rows.get()], now=self.CLOSED + 3000)
            self.assertEqual(db.execute('SELECT kind, received_ms FROM runtime_events ORDER BY id').fetchall(),
                             [('collector_disconnected', self.CLOSED), ('sandbox_out_of_memory', self.CLOSED)])
            self.assertEqual(db.execute('SELECT ended_ms FROM capture_streams').fetchall(), [(self.CLOSED,)])
            db.close()


class EnvironmentTests(unittest.TestCase):
    ONE, TWO = 'a' * 64, 'b' * 64

    def setUp(self):
        self.running = []
        self.limits = {'NanoCpus': 1500000000, 'Memory': 2 * 1024 ** 3, 'Runtime': 'raytace-gvisor'}
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.owner = os.path.join(folder.name, 'one-owner')
        open(self.owner, 'w').close()
        for patch in (mock.patch.object(collector, 'answer', side_effect=self.answer), mock.patch.object(collector, 'ONE_OWNER', self.owner)):
            patch.start()
            self.addCleanup(patch.stop)
        self.writer = Writer('unused')
        self.environments = collector.Environments(self.writer)

    def answer(self, *command):
        if command[:2] == ('docker', 'inspect'):
            return self.limits and json.dumps(self.limits) + '\nsha256:abc'
        if command[:2] == ('docker', 'ps'):
            return None if self.running is None else '\n'.join(self.running)
        return 'runsc version release-20260817.0\nspec: 1.1.0'

    def written(self):
        rows = []
        while not self.writer.rows.empty():
            connection, at, container, kind, body = self.writer.rows.get()
            self.assertEqual(kind, 'sandbox_environment')
            rows.append((connection, at, container, json.loads(body)['concurrent_sandboxes']))
        return rows

    def test_what_is_read_back_from_docker_and_the_machine(self):
        with mock.patch.object(collector.platform, 'machine', return_value='aarch64'), \
             mock.patch.object(collector.os, 'cpu_count', return_value=4), \
             mock.patch.object(collector, 'open', mock.mock_open(read_data='MemTotal:        4005888 kB\nMemFree: 1 kB\n'), create=True):
            self.assertEqual(collector.environment(self.ONE), {
                'sandbox_cpus': 1.5, 'sandbox_memory_mib': 2048, 'vm_cpus': 4, 'vm_memory_mib': 3912, 'architecture': 'arm64',
                'runtime': 'gvisor', 'runtime_version': 'release-20260817.0', 'image_id': 'sha256:abc'})

    def test_what_cannot_be_read_is_none_not_a_guess(self):
        self.limits = None
        with mock.patch.object(collector, 'open', side_effect=FileNotFoundError, create=True):
            facts = collector.environment(self.ONE)
        for key in ('sandbox_cpus', 'sandbox_memory_mib', 'vm_memory_mib', 'runtime', 'runtime_version', 'image_id'):
            self.assertIsNone(facts[key], key)
        # Only a container id is ever handed to Docker.
        with mock.patch.object(collector, 'answer') as asked:
            collector.environment('--help')
        asked.assert_not_called()

    def test_every_running_sandbox_is_told_once_that_the_disk_is_full_and_once_that_it_is_not(self):
        def look(mib, at):
            disk = mock.Mock(f_frsize=4096, f_bavail=mib * 256, f_blocks=7680 * 1024)
            with mock.patch.object(collector.os, 'statvfs', return_value=disk):
                self.environments.disk(at)
            rows = []
            while not self.writer.rows.empty():
                connection, when, container, kind, body = self.writer.rows.get()
                self.assertEqual((when, json.loads(body)['available_bytes']), (at, mib * 1024 ** 2))
                rows.append((connection, container, kind.removeprefix('sandbox_disk_')))
            return rows
        self.assertEqual(look(0, 1), [])   # nobody to tell
        self.environments.live = {'c1': (self.ONE, {}), 'c2': (self.TWO, {})}
        self.assertEqual(look(16, 2), [])
        self.assertEqual(look(15, 3), [('c1', self.ONE, 'full'), ('c2', self.TWO, 'full')])
        # Hovering around the limit is one full disk, not many.
        self.assertEqual(look(0, 4) + look(63, 5), [])
        # One that starts meanwhile is told too; one that ended is not.
        self.environments.change(False, 'c1', self.ONE, 6)
        self.environments.live['c3'] = (self.ONE, {})
        while not self.writer.rows.empty():
            self.writer.rows.get()
        self.assertEqual(look(0, 7), [('c3', self.ONE, 'full')])
        self.assertEqual(look(64, 8), [('c2', self.TWO, 'freed'), ('c3', self.ONE, 'freed')])
        self.assertEqual(look(64, 9), [])
        # On a host shared by several customers it would tell each about the others.
        os.unlink(self.owner)
        self.assertEqual(look(0, 10), [])

    def test_every_running_sandbox_is_told_when_one_starts_or_ends(self):
        self.running = [self.ONE]
        self.environments.change(True, 'c1', self.ONE, 100)
        self.assertEqual(self.written(), [('c1', 100, self.ONE, 1)])
        self.running = [self.ONE, self.TWO]
        self.environments.change(True, 'c2', self.TWO, 200)
        self.assertEqual(self.written(), [('c1', 200, self.ONE, 2), ('c2', 200, self.TWO, 2)])
        # Docker still lists the one whose stream just closed.
        self.environments.change(False, 'c2', self.TWO, 300)
        self.assertEqual(self.written(), [('c1', 300, self.ONE, 1)])
        # The same container started again counts again.
        self.environments.change(True, 'c3', self.TWO, 400)
        self.assertEqual([row[3] for row in self.written()], [2, 2])

    def test_a_sandbox_whose_recording_was_cut_off_still_counts(self):
        self.running = [self.TWO]
        self.environments.change(True, 'c1', self.ONE, 100)
        self.assertEqual(self.written(), [('c1', 100, self.ONE, 2)])

    def test_a_shared_host_never_says_how_many_run(self):
        os.unlink(self.owner)
        self.running = [self.ONE, self.TWO]
        self.environments.change(True, 'c1', self.ONE, 100)
        self.environments.change(True, 'c2', self.TWO, 200)
        self.environments.change(False, 'c2', self.TWO, 300)
        # Nor when the others start and end.
        self.assertEqual(self.written(), [('c1', 100, self.ONE, None), ('c2', 200, self.TWO, None)])

    def test_no_answer_from_docker_is_an_unknown_count(self):
        self.running = None
        self.environments.change(True, 'c1', self.ONE, 100)
        self.assertEqual(self.written(), [('c1', 100, self.ONE, None)])


class RuntimeDatabaseTests(unittest.TestCase):
    def test_a_new_database_another_service_is_writing_is_waited_for(self):
        # The resolver creating its tables in a new runtime.db while the collector
        # starts: switching to WAL then failed at once with "database is locked".
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        path = os.path.join(folder.name, 'runtime.db')
        writer = sqlite3.connect(path, check_same_thread=False)
        self.addCleanup(writer.close)
        writer.execute('BEGIN IMMEDIATE')
        writer.execute('CREATE TABLE lookups (id INTEGER PRIMARY KEY)')
        done = threading.Timer(0.3, writer.commit)
        done.start()
        self.addCleanup(done.cancel)
        db = init_db(path)
        self.assertEqual(db.execute('PRAGMA journal_mode').fetchone()[0], 'wal')
        db.close()


if __name__ == '__main__':
    unittest.main()
