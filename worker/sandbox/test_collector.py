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
