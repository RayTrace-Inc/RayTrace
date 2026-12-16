"""Regression tests for engine file-tool attribution bounds/ties and outside-workspace write facts."""
import os
import sys
import unittest
from pathlib import Path

SANDBOX_DIR = Path(__file__).resolve().parent
if str(SANDBOX_DIR) not in sys.path:
    sys.path.insert(0, str(SANDBOX_DIR))

import engine as rt_engine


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

    def test_outside_workspace_write_emits_fact_while_ignoring_virtual_noise(self):
        eng = object.__new__(rt_engine.Engine)
        eng.calls = {56: ('openat', 'open')}
        eng.facts = {}
        eng.dirty = {}
        eng.clock = lambda: 100.0
        eng.overflowed = float('-inf')

        box = rt_engine.Sandbox('c' * 64)
        box.workspace = '/tmp'
        box.processes[200] = {'start_ns': '100', 'ppid': 1, 'name': 'python3', 'argv': ['python3', 'copy.py'], 'call_id': 'toolu_1', 'own': False}

        # Real outside write -> emits outside_workspace fact
        eng.opened(box, {
            'pid': 200, 'ppid': 1, 'sysno': 56, 'pathname': '/tmp/adv-outside-zone/copy_out.json',
            'flags': os.O_WRONLY | os.O_CREAT, 'errno': 0, 'timestamp_ns': '1000',
        })
        # Routine noise -> ignored
        eng.opened(box, {
            'pid': 200, 'ppid': 1, 'sysno': 56, 'pathname': '/dev/null',
            'flags': os.O_WRONLY, 'errno': 0, 'timestamp_ns': '1001',
        })
        eng.opened(box, {
            'pid': 200, 'ppid': 1, 'sysno': 56, 'pathname': '/tmp/claude-1234-cwd',
            'flags': os.O_WRONLY | os.O_CREAT, 'errno': 0, 'timestamp_ns': '1002',
        })

        paths = [f['path'] for f in eng.facts.values() if f['kind'] == 'file']
        self.assertEqual(paths, ['/tmp/adv-outside-zone/copy_out.json'])
        fact = next(iter(eng.facts.values()))
        self.assertEqual(fact['guard'], 'outside_workspace')
        self.assertEqual(fact['call_id'], 'toolu_1')
        self.assertTrue(fact['basis']['outside_workspace'])


if __name__ == '__main__':
    unittest.main()
