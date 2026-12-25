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
    def test_overlapping_writers_do_not_claim_one_call_id(self):
        eng = _make_engine()
        with tempfile.TemporaryDirectory() as ws:
            target = Path(ws) / 'shared.txt'
            target.write_text('before')
            box = rt_engine.Sandbox('a' * 64)
            box.workspace = ws
            box.guarded = {'shared.txt': 'project'}
            box.photos['shared.txt'] = rt_engine.photo(ws, 'shared.txt')
            for pid, call_id in ((201, 'first'), (202, 'second')):
                box.processes[pid] = {'start_ns': str(pid), 'ppid': 1, 'name': 'python3',
                                      'argv': ['python3', 'edit.py'], 'call_id': call_id, 'own': False}
                eng.opened(box, {'pid': pid, 'ppid': 1, 'sysno': 56,
                                 'pathname': '/workspace/shared.txt',
                                 'flags': 1 | rt_engine.O_TRUNC, 'errno': 0,
                                 'timestamp_ns': str(time.time_ns())})
            target.write_text('after')
            eng.noticed(box, 'shared.txt', ['modify', 'close_write'])
            eng.look(box, 'shared.txt')
        fact, = (f for f in eng.facts.values() if f['kind'] == 'file')
        self.assertEqual(fact['certainty'], 'one_of')
        self.assertIsNone(fact['call_id'])
        self.assertIsNone(fact['basis']['syscall'])
        self.assertEqual({c['call_id'] for c in fact['basis']['candidates']}, {'first', 'second'})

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

    def test_relative_outside_deletion_operands_resolve_against_verified_cwd_only(self):
        # 1. Bare relative operand after cd /tmp/adv-outside-zone (RT-25 / RT-39 repro)
        for argv, cwd, expected_path in (
            (['rm', 'ephemeral.txt'], '/tmp/adv-outside-zone', '/tmp/adv-outside-zone/ephemeral.txt'),
            (['rm', '-f', './ephemeral.txt'], '/tmp/adv-outside-zone', '/tmp/adv-outside-zone/ephemeral.txt'),
            (['rm', '../other-zone/ephemeral.txt'], '/tmp/adv-outside-zone', '/tmp/other-zone/ephemeral.txt'),
            (['rm', '--', '-dash-file.txt'], '/tmp/adv-outside-zone', '/tmp/adv-outside-zone/-dash-file.txt'),
            (['rm', 'outside.txt'], '/workspace2', '/workspace2/outside.txt'),
        ):
            with self.subTest(argv=argv, cwd=cwd):
                eng = _make_engine()
                box = rt_engine.Sandbox('a' * 64)
                box.processes[300] = {'start_ns': '100', 'ppid': 1, 'name': 'rm', 'argv': argv, 'cwd': cwd, 'call_id': 'toolu_rel', 'own': False}
                eng.numbered_call(box, {'pid': 300, 'ppid': 1, 'sysno': 35, 'errno': 0, 'timestamp_ns': '4000', 'cwd': cwd})
                fact, = eng.facts.values()
                self.assertEqual(fact['path'], expected_path)
                self.assertEqual(fact['guard'], 'outside_workspace')
                self.assertEqual(fact['effect'], 'deleted')
                self.assertEqual(fact['certainty'], 'possible')
                self.assertFalse(fact['basis']['resolved_verified'])
                self.assertEqual(fact['basis']['resolution'], 'argv_lexical')
                self.assertEqual(fact['basis']['base_origin'], 'event_cwd')

        # 2. Refused relative deletion (EACCES) stays 'attempted', never 'deleted'
        eng_deny = _make_engine()
        box_deny = rt_engine.Sandbox('b' * 64)
        box_deny.processes[301] = {'start_ns': '100', 'ppid': 1, 'name': 'rm', 'argv': ['rm', 'locked.txt'], 'call_id': 'toolu_deny', 'own': False}
        eng_deny.numbered_call(box_deny, {'pid': 301, 'ppid': 1, 'sysno': 35, 'errno': 13, 'timestamp_ns': '4001', 'cwd': '/tmp/adv-outside-zone'})
        fact_deny, = eng_deny.facts.values()
        self.assertEqual(fact_deny['path'], '/tmp/adv-outside-zone/locked.txt')
        self.assertEqual(fact_deny['effect'], 'attempted')
        self.assertEqual(fact_deny['certainty'], 'attempted')
        self.assertEqual(fact_deny['intent'], 'delete')

        # 3. Missing cwd, unsupported non-AT_FDCWD dirfd without fd_path, or non-utility command must NOT invent a path
        for argv, ev in (
            (['rm', 'ephemeral.txt'], {'pid': 302, 'ppid': 1, 'sysno': 35, 'errno': 0, 'timestamp_ns': '4002'}),
            (['rm', 'ephemeral.txt'], {'pid': 302, 'ppid': 1, 'sysno': 35, 'errno': 0, 'timestamp_ns': '4003', 'cwd': '/tmp/adv-outside-zone', 'dirfd': 7}),
            (['python3', 'helper.py'], {'pid': 302, 'ppid': 1, 'sysno': 35, 'errno': 0, 'timestamp_ns': '4004', 'cwd': '/tmp/adv-outside-zone'}),
        ):
            with self.subTest(unresolved_argv=argv, ev=ev):
                eng_u = _make_engine()
                box_u = rt_engine.Sandbox('c' * 64)
                box_u.processes[302] = {'start_ns': '100', 'ppid': 1, 'name': argv[0], 'argv': argv, 'call_id': 'toolu_u', 'own': False}
                eng_u.numbered_call(box_u, ev)
                self.assertEqual(list(eng_u.facts.values()), [])

        # 4. Multiple relative outside operands AND mixed workspace+outside operands stay ambiguous (#960 Finding 1)
        for multi_argv in (
            ['rm', 'a.txt', 'b.txt'],
            ['rm', '/workspace/inside.txt', 'ephemeral.txt'],
            ['rm', 'ephemeral.txt', '/workspace/inside.txt'],
            ['mv', '/workspace/a.txt', '/workspace/b.txt', '/tmp/adv-outside-zone'],
        ):
            with self.subTest(multi_argv=multi_argv):
                eng_multi = _make_engine()
                box_multi = rt_engine.Sandbox('d' * 64)
                box_multi.processes[303] = {'start_ns': '100', 'ppid': 1, 'name': multi_argv[0], 'argv': multi_argv, 'call_id': 'toolu_m', 'own': False}
                eng_multi.numbered_call(box_multi, {
                    'pid': 303, 'ppid': 1, 'sysno': 276 if multi_argv[0] == 'mv' else 35,
                    'errno': 0, 'timestamp_ns': '4005', 'cwd': '/tmp/adv-outside-zone',
                })
                fact_m, = eng_multi.facts.values()
                self.assertIsNone(fact_m['path'])
                self.assertEqual(fact_m['basis']['resolution'], 'unknown')

        # 5. cwd provenance (#960 Finding 2): event_cwd overrides exec_cwd after chdir;
        # cloned child never inherits stale parent exec_cwd
        eng_cwd = _make_engine()
        box_cwd = rt_engine.Sandbox('e' * 64)
        box_cwd.processes[400] = {'start_ns': '100', 'ppid': 1, 'name': 'bash', 'argv': ['bash'], 'exec_cwd': '/tmp/stale-parent', 'call_id': 'toolu_p', 'own': False}
        # Cloned child with no exec_cwd of its own and no event cwd must NOT inherit parent's /tmp/stale-parent
        box_cwd.processes[401] = {'start_ns': '101', 'ppid': 400, 'name': 'rm', 'argv': ['rm', 'ephemeral.txt'], 'call_id': 'toolu_p', 'own': False}
        eng_cwd.numbered_call(box_cwd, {'pid': 401, 'ppid': 400, 'sysno': 35, 'errno': 0, 'timestamp_ns': '4010'})
        self.assertEqual(list(eng_cwd.facts.values()), [])

        # Same-PID exec_cwd is used with explicit base_origin='exec_cwd' when event omits cwd,
        # and an explicit event cwd after chdir overrides exec_cwd with base_origin='event_cwd'.
        box_cwd.processes[402] = {'start_ns': '102', 'ppid': 400, 'name': 'rm', 'argv': ['rm', 'ephemeral.txt'], 'exec_cwd': '/tmp/dir-a', 'call_id': 'toolu_p', 'own': False}
        eng_cwd.numbered_call(box_cwd, {'pid': 402, 'ppid': 400, 'sysno': 35, 'errno': 0, 'timestamp_ns': '4011'})
        eng_cwd.numbered_call(box_cwd, {'pid': 402, 'ppid': 400, 'sysno': 35, 'errno': 0, 'timestamp_ns': '4012', 'cwd': '/tmp/dir-b'})
        by_path = {f['path']: f for f in eng_cwd.facts.values()}
        self.assertEqual(by_path['/tmp/dir-a/ephemeral.txt']['basis']['base_origin'], 'exec_cwd')
        self.assertEqual(by_path['/tmp/dir-b/ephemeral.txt']['basis']['base_origin'], 'event_cwd')


if __name__ == '__main__':
    unittest.main()
