import contextlib
import io
import json
import os
import subprocess
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import local_disk
from local_disk import KEEPER, KEPT, MIB, NEW_SANDBOX, TO_START

PARENT = 'rtp-' + 'a' * 32
CHILD = 'rtp-' + 'b' * 32


class Disk(unittest.TestCase):
    """A disk of 4 KiB blocks: `free` bytes unused, `kept` of them not for sandboxes."""
    def setUp(self):
        self.free, self.kept, self.uid, self.options = 8192 * MIB, 0, 0, 'rw,errors=remount-ro'
        self.commands, self.du = [], '1024\t/x\n'
        for patch in (mock.patch.object(local_disk.os, 'statvfs', side_effect=self.statvfs),
                      mock.patch.object(local_disk.os, 'stat', return_value=SimpleNamespace(st_dev=os.makedev(253, 1))),
                      mock.patch.object(local_disk, 'mounted', side_effect=lambda name: ('/', self.options.split(','))),
                      mock.patch.object(local_disk.subprocess, 'run', side_effect=self.command)):
            patch.start()
            self.addCleanup(patch.stop)

    def statvfs(self, _):
        return SimpleNamespace(f_frsize=4096, f_blocks=30 * 1024 * MIB // 4096, f_bfree=self.free // 4096,
                               f_bavail=max(0, self.free - self.kept) // 4096)

    def command(self, command, **_):
        out = ''
        if command[:2] == ['tune2fs', '-l']:
            out = f'Block size:               4096\nReserved block count:     {self.kept // 4096}\nReserved blocks uid:      {self.uid} (user x)\n'
        else:
            self.commands.append(command[0])
        if command[:2] == ['tune2fs', '-r']:
            self.kept, self.uid = int(command[2]) * 4096, int(command[4])
        if command[0] == 'mount':
            self.options += f',resuid={KEEPER}'
        if command[0] == 'du':
            out = self.du
        return subprocess.CompletedProcess(command, 0, out, '')


class KeepTests(Disk):
    def test_a_part_is_kept_from_sandboxes_once(self):
        local_disk.keep()
        # Not root's to use: gVisor writes a sandbox's files as root.
        self.assertEqual((self.kept, self.uid), (KEPT, KEEPER))
        self.assertIn(f'resuid={KEEPER}', self.options)
        self.assertEqual(self.commands, ['tune2fs', 'mount'])
        local_disk.keep()
        self.assertEqual(self.commands, ['tune2fs', 'mount'])

    def test_a_disk_that_cannot_be_set_stops_nothing(self):
        for error in (FileNotFoundError('tune2fs'), subprocess.CalledProcessError(1, 'tune2fs')):
            with mock.patch.object(local_disk.subprocess, 'run', side_effect=error), contextlib.redirect_stderr(io.StringIO()) as said:
                local_disk.keep()
            self.assertIn('no disk space could be kept', said.getvalue())

    def test_a_full_disk_lends_some_to_a_start_and_takes_it_back(self):
        local_disk.keep()
        with local_disk.room():
            self.assertEqual(self.kept, KEPT)   # plenty left: nothing to lend
        self.free = KEPT
        with self.assertRaises(SystemExit), local_disk.room():
            self.assertEqual(local_disk.available(), TO_START)
            sys.exit(1)
        self.assertEqual(self.kept, KEPT)
        # The recorder has used most of it: never more than half is lent.
        self.free = 100 * MIB
        with local_disk.room():
            self.assertEqual(self.kept, KEPT // 2)


class MountedTests(unittest.TestCase):
    def test_the_whole_disk_is_found_not_a_folder_of_it(self):
        table = mock.mock_open(read_data='50 1 253:1 /var/x /mnt rw shared:1 - ext4 /dev/vda1 rw\n'
                                         '29 1 253:1 / / rw,relatime shared:1 - ext4 /dev/vda1 rw,resuid=65533\n')
        with mock.patch.object(local_disk, 'open', table, create=True):
            self.assertEqual(local_disk.mounted('253:1'), ('/', ['rw', 'resuid=65533']))
            with self.assertRaises(ValueError):
                local_disk.mounted('8:1')


class RunTests(Disk):
    def run_with(self, *args, stdin=b''):
        """What the core is called with, or why it was not."""
        seen = {}
        def main(extra_actions, argv):
            seen.update(argv=argv, kept=self.kept, actions=extra_actions)
            if argv[0] == 'branch':
                seen['request'] = sys.stdin.buffer.read()
        with mock.patch.object(sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(stdin))):
            local_disk.run(main, args)
        return seen

    def test_a_create_is_refused_before_the_core_is_called(self):
        self.free = KEPT + NEW_SANDBOX + 100 * MIB
        self.assertEqual(self.run_with('create', CHILD, '--needs', str(100 * MIB), '--archive', '-')['argv'],
                         ['create', CHILD, '--archive', '-'])
        with self.assertRaises(SystemExit) as refused:
            self.run_with('create', CHILD, '--needs', str(101 * MIB))
        self.assertRegex(refused.exception.code, r'^RayTrace: The disk all local sandboxes share has 1\.1 GB left.*Nothing was created')
        self.assertNotIn('\n', refused.exception.code)
        self.assertLess(len(refused.exception.code), 300 - len('branch failed: '))   # the Playground shows 300

    def test_a_branch_needs_room_for_what_it_copies_and_the_core_still_gets_the_request(self):
        request = json.dumps({'parent': PARENT, 'workspace_mode': 'live'}).encode()
        self.du = f'{2048 * 1024}\t/x\n'   # 2 GB each for the workspace and /opt/env
        self.free = KEPT + NEW_SANDBOX + 4096 * MIB
        self.assertEqual(self.run_with('branch', CHILD, stdin=request)['request'], request)
        self.free -= MIB
        with self.assertRaises(SystemExit):
            self.run_with('branch', CHILD, stdin=request)
        empty = json.dumps({'parent': PARENT, 'workspace_mode': 'empty', 'inherit_env': False}).encode()
        self.assertEqual(self.run_with('branch', CHILD, stdin=empty)['request'], empty)
        # What is no request, or names no sandbox, is the core's to refuse.
        for bad in (b'nonsense', b'[]', json.dumps({'parent': '../../etc'}).encode()):
            self.assertEqual(self.run_with('branch', CHILD, stdin=bad)['request'], bad)

    def test_a_full_disk_still_starts_and_deletes(self):
        self.free = KEPT
        self.assertEqual(self.run_with('start', CHILD)['kept'], KEPT - TO_START)
        self.assertEqual(self.kept, KEPT)
        self.assertEqual(self.run_with('delete', CHILD)['kept'], KEPT)

    def test_the_report_is_what_sandboxes_can_use(self):
        local_disk.keep()
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.run_with('disk')['actions']['disk'](None, None)
        self.assertEqual(json.loads(out.getvalue()), {'total_bytes': 30 * 1024 * MIB, 'available_bytes': 8192 * MIB - KEPT})


if __name__ == '__main__':
    unittest.main()
