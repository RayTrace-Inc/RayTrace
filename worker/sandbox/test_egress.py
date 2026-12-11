import ipaddress
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import egress


def policy(default='deny', rules=(), mode='enforce'):
    return egress.validate({'mode': mode, 'default': default, 'rules': list(rules)})


def chain_decides(rules, ip, port, protocol='tcp'):
    """What the compiled chain does with a packet: 'REJECT', or 'RETURN' to DOCKER-USER."""
    there = ipaddress.ip_address(ip)
    for rule in rules:
        args = dict(zip(rule[::2], rule[1::2]))
        if '-d' in args and there not in ipaddress.ip_network(args['-d']):
            continue
        if '--dport' in args and (args['-p'] != protocol or int(args['--dport']) != port):
            continue
        return args['-j']
    raise AssertionError('the chain must end in a decision')


class ValidateTests(unittest.TestCase):
    def test_a_parsed_policy_is_kept_as_its_rules(self):
        kept = policy('deny', [{'action': 'allow', 'cidr': '140.82.112.0/20', 'ports': [443], 'label': 'github'},
                               {'action': 'deny', 'cidr': '1.2.3.4'}])
        self.assertEqual(kept['rules'][0], {'action': 'allow', 'cidr': '140.82.112.0/20', 'ports': [443], 'domain': None, 'label': 'github'})
        self.assertEqual(kept['rules'][1]['cidr'], '1.2.3.4/32')

    def test_enforce_refuses_domain_rules_audit_keeps_them(self):
        with self.assertRaisesRegex(ValueError, 'cannot be enforced yet'):
            policy('deny', [{'action': 'allow', 'domain': '*.github.com'}])
        kept = policy('deny', [{'action': 'allow', 'domain': '*.github.com'}], mode='audit')
        self.assertEqual(kept['rules'][0]['domain'], '*.github.com')

    def test_bad_input_is_refused(self):
        for sent in ({'mode': 'block'}, {'default': 'maybe'}, {'rules': [{'action': 'allow'}]},
                     {'rules': [{'action': 'allow', 'cidr': '300.1.1.1'}]},
                     {'rules': [{'action': 'allow', 'cidr': '1.1.1.1', 'ports': [0]}]},
                     {'rules': [{'action': 'allow', 'cidr': '1.1.1.1', 'ports': [True]}]},
                     {'rules': [{'action': 'drop', 'cidr': '1.1.1.1'}]}, []):
            with self.assertRaises(ValueError, msg=sent):
                egress.validate(sent)


class DecisionTests(unittest.TestCase):
    def test_first_match_wins_then_the_default(self):
        kept = policy('deny', [{'action': 'deny', 'cidr': '140.82.113.4', 'label': 'one host'},
                               {'action': 'allow', 'cidr': '140.82.112.0/20', 'ports': [443], 'label': 'github'}])
        self.assertEqual(egress.evaluate(kept, '140.82.113.4', 443), (True, 'one host'))
        self.assertEqual(egress.evaluate(kept, '140.82.113.5', 443), (False, 'github'))
        self.assertEqual(egress.evaluate(kept, '140.82.113.5', 22), (True, 'default'))
        self.assertEqual(egress.evaluate(kept, '93.184.216.34', 80), (True, 'default'))

    def test_private_ranges_and_audit_are_never_blocked_by_a_policy(self):
        # network.py governs those: the bridge must stay reachable under default: deny.
        kept = policy('deny')
        self.assertEqual(egress.evaluate(kept, '192.168.5.2', 8799), (False, None))
        self.assertEqual(egress.evaluate(kept, '10.0.0.1', 443), (False, None))
        self.assertEqual(egress.evaluate(policy('deny', mode='audit'), '93.184.216.34', 443), (False, None))
        self.assertEqual(egress.evaluate(None, '93.184.216.34', 443), (False, None))

    def test_the_compiled_chain_decides_what_evaluate_decides(self):
        kept = policy('deny', [{'action': 'deny', 'cidr': '140.82.113.4'},
                               {'action': 'allow', 'cidr': '140.82.112.0/20', 'ports': [443, 22]},
                               {'action': 'allow', 'cidr': '151.101.0.0/16'}])
        rules = egress.compile_rules(kept)
        for ip in ('140.82.113.4', '140.82.113.5', '151.101.1.1', '93.184.216.34', '192.168.5.2', '172.30.60.1'):
            for port in (22, 53, 443, 8799):
                blocked, _ = egress.evaluate(kept, ip, port)
                self.assertEqual(chain_decides(rules, ip, port), 'REJECT' if blocked else 'RETURN', (ip, port))
        allow_all = egress.compile_rules(policy('allow', [{'action': 'deny', 'cidr': '1.2.3.0/24', 'ports': [25]}]))
        self.assertEqual(chain_decides(allow_all, '1.2.3.9', 25), 'REJECT')
        self.assertEqual(chain_decides(allow_all, '1.2.3.9', 25, 'udp'), 'REJECT')
        self.assertEqual(chain_decides(allow_all, '1.2.3.9', 443), 'RETURN')


class ReconcileTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        patch = mock.patch.object(egress, 'POLICIES', Path(folder.name))
        patch.start()
        self.addCleanup(patch.stop)
        self.calls = []
        self.existing = {'DOCKER-USER': [], 'chains': []}

        def iptables(*args, check=True):
            self.calls.append(args)
            out = ''
            if args == ('-S', 'DOCKER-USER'):
                out = '\n'.join(['-N DOCKER-USER'] + self.existing['DOCKER-USER'])
            elif args == ('-S',):
                out = '\n'.join(f'-N {name}' for name in self.existing['chains'])
            return mock.Mock(stdout=out, returncode=0 if args[:2] != ('-n', '-L') else 1)
        patch = mock.patch.object(egress, 'iptables', iptables)
        patch.start()
        self.addCleanup(patch.stop)

    def test_only_running_sandboxes_with_an_enforced_policy_get_a_chain(self):
        egress.save('rtp-a', policy('deny', [{'action': 'allow', 'cidr': '140.82.112.0/20'}]))
        egress.save('rtp-b', policy('deny', mode='audit'))
        egress.save('rtp-c', policy('deny'))
        stale = egress.chain('rtp-gone')
        self.existing = {'DOCKER-USER': [f'-A DOCKER-USER -i br-raytace -s 172.30.60.9/32 -j {stale}'], 'chains': [stale]}
        enforced = egress.reconcile({'rtp-a': '172.30.60.2', 'rtp-b': '172.30.60.3'})   # rtp-c is stopped
        self.assertEqual(enforced, ['rtp-a'])
        self.assertIn(('-D', 'DOCKER-USER', '-i', 'br-raytace', '-s', '172.30.60.9/32', '-j', stale), self.calls)
        self.assertIn(('-X', stale), self.calls)
        name = egress.chain('rtp-a')
        self.assertIn(('-I', 'DOCKER-USER', '1', '-i', 'br-raytace', '-s', '172.30.60.2/32', '-j', name), self.calls)
        self.assertEqual(self.calls[-2], ('-A', name, '-j', 'REJECT'))   # the default, last in its chain
        self.assertFalse(any(egress.chain('rtp-b') in call or egress.chain('rtp-c') in call for call in self.calls))

    def test_a_policy_is_kept_root_only_and_forgotten(self):
        egress.save('rtp-a', policy('deny'))
        self.assertEqual(json.loads((egress.POLICIES / 'rtp-a.json').read_text())['default'], 'deny')
        egress.save('rtp-a', None)
        self.assertIsNone(egress.load('rtp-a'))


if __name__ == '__main__':
    unittest.main()
