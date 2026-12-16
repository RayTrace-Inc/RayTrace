"""Regression tests for engine file-tool attribution bounds/ties and outside-workspace evidence."""
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

SANDBOX_DIR = Path(__file__).resolve().parent
if str(SANDBOX_DIR) not in sys.path:
    sys.path.insert(0, str(SANDBOX_DIR))

import engine as rt_engine


def _make_engine():
    eng = object.__new__(rt_engine.Engine)
    eng.calls = {
        56: ('openat', 'open'),
        35: ('unlinkat', 'remove'),
        276: ('renameat2', 'rename'),
    }
    eng.facts = {}
    eng.dirty = {}
    eng.clock = lambda: 100.0
    eng.overflowed = float('-inf')
    return eng


class TestEngineAttributionAndOutsideWrites(unittest.TestCase):
    def test_overlapping_file_tool_windows_stay_ambiguous_and_open_windows_cap(self):
        ms = 1_000_000
        t0 = 1_700_000_000_000 * ms
        eng = object.__new__(rt_engine.Engine)

        class Box:
            def __init__(self):
                self.processes = {100: {'ppid': 1}, 101: {'ppid': 100}, 102: {'ppid': 100}}
                self.tools = []

        box = Box()
        eng.announced(box, 101, 'call_A', 'begin', 'ledger/core.py', t0)
        eng.announced(box, 102, 'call_B', 'begin', 'ledger/core.py', t0 + 50 * ms)
        eng.announced(box, 101, 'call_A', 'end', 'ledger/core.py', t0 + 200 * ms)
        eng.announced(box, 102, 'call_B', 'end', 'ledger/core.py', t0 + 250 * ms)
        self.assertIsNone(eng.called(box, {'pid': 100}, 'ledger/core.py', t0 + 120 * ms).get('call_id'))

        # Missing end announcement is bounded after OPEN_TOOL_MAX_NS (30s)
        box2 = Box()
        eng.announced(box2, 101, 'call_open', 'begin', 'ledger/core.py', t0)
        self.assertEqual(eng.called(box2, {'pid': 100}, 'ledger/core.py', t0 + 5_000 * ms).get('call_id'), 'call_open')
        self.assertIsNone(eng.called(box2, {'pid': 100}, 'ledger/core.py', t0 + 60_000 * ms).get('call_id'))

    def test_outside_open_distinguishes_attempted_opened_created_and_modified(self):
        eng = _make_engine()
        box = rt_engine.Sandbox('c' * 64)
        box.workspace = '/tmp'
        box.processes[200] = {'start_ns': '100', 'ppid': 1, 'name': 'python3', 'argv': ['python3', 'copy.py'], 'call_id': 'toolu_1', 'own': False}

        # 1. Bare O_WRONLY|O_CREAT (no O_EXCL) must NOT claim 'created'
        eng.opened(box, {
            'pid': 200, 'ppid': 1, 'sysno': 56, 'pathname': '/tmp/zone/existing_or_new.txt',
            'flags': 1 | rt_engine.O_CREAT, 'errno': 0, 'timestamp_ns': '1000',
        })
        # 2. Bare O_WRONLY open (no O_TRUNC) must NOT claim 'written'
        eng.opened(box, {
            'pid': 200, 'ppid': 1, 'sysno': 56, 'pathname': '/tmp/zone/opened_only.txt',
            'flags': 1, 'errno': 0, 'timestamp_ns': '1001',
        })
        # 3. O_CREAT|O_EXCL -> kernel guarantees new creation
        eng.opened(box, {
            'pid': 200, 'ppid': 1, 'sysno': 56, 'pathname': '/tmp/zone/exclusive_new.txt',
            'flags': 1 | rt_engine.O_CREAT | rt_engine.O_EXCL, 'errno': 0, 'timestamp_ns': '1002',
        })
        # 4. O_TRUNC -> kernel truncated at open ('modified')
        eng.opened(box, {
            'pid': 200, 'ppid': 1, 'sysno': 56, 'pathname': '/tmp/zone/truncated.txt',
            'flags': 1 | rt_engine.O_TRUNC, 'errno': 0, 'timestamp_ns': '1003',
        })
        # 5. Refused write (EACCES) -> 'attempted'
        eng.opened(box, {
            'pid': 200, 'ppid': 1, 'sysno': 56, 'pathname': '/tmp/zone/denied.txt',
            'flags': 1 | rt_engine.O_CREAT, 'errno': 13, 'timestamp_ns': '1004',
        })

        by_path = {f['path']: f for f in eng.facts.values() if f['kind'] == 'file'}
        self.assertEqual(by_path['/tmp/zone/existing_or_new.txt']['effect'], 'opened_for_writing')
        self.assertEqual(by_path['/tmp/zone/existing_or_new.txt']['certainty'], 'possible')
        self.assertEqual(by_path['/tmp/zone/existing_or_new.txt']['basis']['resolution'], 'lexical')
        self.assertFalse(by_path['/tmp/zone/existing_or_new.txt']['basis']['resolved_verified'])

        self.assertEqual(by_path['/tmp/zone/opened_only.txt']['effect'], 'opened_for_writing')
        self.assertEqual(by_path['/tmp/zone/opened_only.txt']['certainty'], 'possible')

        self.assertEqual(by_path['/tmp/zone/exclusive_new.txt']['effect'], 'created')
        self.assertEqual(by_path['/tmp/zone/exclusive_new.txt']['certainty'], 'confirmed')

        self.assertEqual(by_path['/tmp/zone/truncated.txt']['effect'], 'modified')
        self.assertEqual(by_path['/tmp/zone/truncated.txt']['certainty'], 'confirmed')

        self.assertEqual(by_path['/tmp/zone/denied.txt']['effect'], 'attempted')
        self.assertEqual(by_path['/tmp/zone/denied.txt']['certainty'], 'attempted')
        self.assertEqual(by_path['/tmp/zone/denied.txt']['basis']['errno'], 'EACCES')

    def test_symlink_escape_temp_delete_and_cross_dir_rename_recorded(self):
        eng = _make_engine()
        with tempfile.TemporaryDirectory() as ws:
            # Workspace symlink pointing outside /workspace
            os.symlink('/tmp/adv-outside-zone/sym_target.txt', os.path.join(ws, 'escape_link'))
            box = rt_engine.Sandbox('d' * 64)
            box.workspace = ws
            box.processes[201] = {'start_ns': '100', 'ppid': 1, 'name': 'python3', 'argv': ['python3', 'sym.py'], 'call_id': 'toolu_sym', 'own': False}
            box.processes[202] = {'start_ns': '101', 'ppid': 1, 'name': 'rm', 'argv': ['rm', '/tmp/adv-outside-zone/temp.tmp'], 'call_id': 'toolu_rm', 'own': False}
            box.processes[203] = {'start_ns': '102', 'ppid': 1, 'name': 'mv', 'argv': ['mv', '/workspace/a.txt', '/tmp/adv-outside-zone/moved.txt'], 'call_id': 'toolu_mv', 'own': False}

            # Write via workspace symlink -> resolves target outside workspace via readlink
            eng.opened(box, {
                'pid': 201, 'ppid': 1, 'sysno': 56, 'pathname': '/workspace/escape_link',
                'flags': 1 | rt_engine.O_TRUNC, 'errno': 0, 'timestamp_ns': '2000',
            })
            # Temporary create + delete outside workspace
            eng.opened(box, {
                'pid': 202, 'ppid': 1, 'sysno': 56, 'pathname': '/tmp/adv-outside-zone/temp.tmp',
                'flags': 1 | rt_engine.O_CREAT | rt_engine.O_EXCL, 'errno': 0, 'timestamp_ns': '2001',
            })
            eng.numbered_call(box, {
                'pid': 202, 'ppid': 1, 'sysno': 35, 'errno': 0, 'timestamp_ns': '2002', 'cwd': '/workspace',
            })
            # Cross-directory rename out of workspace
            eng.numbered_call(box, {
                'pid': 203, 'ppid': 1, 'sysno': 276, 'errno': 0, 'timestamp_ns': '2003', 'cwd': '/workspace',
            })

        facts = [f for f in eng.facts.values() if f['kind'] == 'file']
        sym_fact = next(f for f in facts if f['path'] == '/tmp/adv-outside-zone/sym_target.txt')
        self.assertEqual(sym_fact['guard'], 'outside_workspace')
        self.assertEqual(sym_fact['effect'], 'opened_for_writing')
        self.assertEqual(sym_fact['certainty'], 'possible')
        self.assertEqual(sym_fact['basis']['resolution'], 'symlink_lexical')
        self.assertFalse(sym_fact['basis']['resolved_verified'])
        self.assertEqual(sym_fact['basis']['via_symlink'], 'escape_link')

        temp_effects = {f['effect'] for f in facts if f['path'] == '/tmp/adv-outside-zone/temp.tmp'}
        self.assertEqual(temp_effects, {'created', 'deleted'})

        mv_fact = next(f for f in facts if f['path'] == '/tmp/adv-outside-zone/moved.txt')
        self.assertEqual(mv_fact['effect'], 'renamed')
        self.assertEqual(mv_fact['certainty'], 'possible')
        self.assertEqual(mv_fact['basis']['resolution'], 'argv_lexical')

    def test_pathless_syscall_does_not_credit_each_argument(self):
        for argv in (['python3', '/tmp/helper.py', '/tmp/target'],
                     ['python3', '/tmp/helper.py'], ['rm', '/tmp/a', '/tmp/b'],
                     ['mv', '/tmp/a', '/tmp/b']):
            for errno in (0, 13):
                with self.subTest(argv=argv, errno=errno):
                    eng = _make_engine()
                    box = rt_engine.Sandbox('d' * 64)
                    box.processes[201] = {'start_ns': '100', 'ppid': 1, 'name': argv[0],
                                          'argv': argv, 'call_id': 'toolu_1', 'own': False}
                    eng.numbered_call(box, {
                        'pid': 201, 'ppid': 1, 'sysno': 276 if argv[0] == 'mv' else 35,
                        'errno': errno, 'timestamp_ns': '2000', 'cwd': '/workspace',
                    })
                    fact, = eng.facts.values()
                    self.assertIsNone(fact['path'])
                    self.assertNotIn('outside_workspace', fact['basis'])
                    self.assertEqual(fact['basis']['resolution'], 'unknown')
                    self.assertEqual(fact['call_id'], 'toolu_1')
                    self.assertEqual(fact['effect'], 'attempted' if errno else
                                     ('renamed' if argv[0] == 'mv' else 'deleted'))

    def test_narrow_noise_filter_preserves_user_config_and_local_while_ignoring_virtual_and_harness(self):
        eng = _make_engine()
        box = rt_engine.Sandbox('e' * 64)
        box.workspace = '/tmp'
        box.processes[210] = {'start_ns': '100', 'ppid': 1, 'name': 'sh', 'argv': ['sh', '-c', 'x'], 'call_id': 'toolu_cfg', 'own': False}

        for idx, path in enumerate((
            '/home/agent/.config/git/config',
            '/home/agent/.local/bin/evil-helper',
            '/home/agent/.cache/custom.dat',
            '/dev/null',
            '/proc/self/oom_score_adj',
            '/tmp/claude-1234-cwd',
            '/home/agent/.claude/settings.json',
        )):
            eng.opened(box, {
                'pid': 210, 'ppid': 1, 'sysno': 56, 'pathname': path,
                'flags': 1 | rt_engine.O_TRUNC, 'errno': 0, 'timestamp_ns': str(3000 + idx),
            })

        paths = sorted(f['path'] for f in eng.facts.values() if f['kind'] == 'file')
        self.assertEqual(paths, [
            '/home/agent/.cache/custom.dat',
            '/home/agent/.config/git/config',
            '/home/agent/.local/bin/evil-helper',
        ])

    def test_hardlink_mutation_is_attributed_to_writer(self):
        eng = _make_engine()
        with tempfile.TemporaryDirectory() as ws:
            target = Path(ws) / 'ledger.py'
            alias = Path(ws) / 'alias_hardlink.py'
            target.write_text('v1')
            os.link(target, alias)

            box = rt_engine.Sandbox('f' * 64)
            box.workspace = ws
            box.guarded = {'ledger.py': 'project'}
            box.photos['ledger.py'] = rt_engine.photo(ws, 'ledger.py')
            box.processes[220] = {'start_ns': '100', 'ppid': 1, 'name': 'python3', 'argv': ['python3', 'edit.py'], 'call_id': 'toolu_hl', 'own': False}

            eng.opened(box, {
                'pid': 220, 'ppid': 1, 'sysno': 56, 'pathname': '/workspace/alias_hardlink.py',
                'flags': 1 | rt_engine.O_TRUNC, 'errno': 0, 'timestamp_ns': str(time.time_ns()),
            })
            alias.write_text('v2-via-hardlink')
            eng.noticed(box, 'ledger.py', ['modify', 'close_write'])
            eng.look(box, 'ledger.py')

        facts = [f for f in eng.facts.values() if f['kind'] == 'file' and f['path'] == 'ledger.py']
        self.assertEqual(len(facts), 1)
        self.assertEqual(facts[0]['call_id'], 'toolu_hl')
        self.assertEqual(facts[0]['certainty'], 'confirmed')
        self.assertEqual(facts[0]['basis']['resolution'], 'link')
        self.assertEqual(facts[0]['basis']['via'], 'alias_hardlink.py')


if __name__ == '__main__':
    unittest.main()
