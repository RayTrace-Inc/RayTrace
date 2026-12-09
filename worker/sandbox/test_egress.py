import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import network

PRIVATE = ('DOCKER-USER', '-i br-raytace -d 10.0.0.0/8 -j REJECT')   # network.py's own, from run()
DENY = ('DOCKER-USER', f'-i br-raytace -j REJECT -m comment --comment {network.COMMENT}')


class Fake:
    """iptables as far as the policy uses it (rules as (chain, text))."""

    def __init__(self, present=()):
        self.rules = list(present)

    def __call__(self, *args):
        result = lambda code, out='': type('Result', (), {'returncode': code, 'stdout': out})()
        flag, chain, rest = args[0], args[1], args[2:]
        key = (chain, ' '.join(rest))
        if flag == '-S':
            return result(0, ''.join(f'-A {name} {text}\n' for name, text in self.rules))
        if flag == '-C':
            return result(0 if key in self.rules else 1)
        if flag == '-D' and key not in self.rules:
            return result(1)
        if flag == '-D':
            self.rules.remove(key)
        elif flag == '-I':   # -I CHAIN N rule...
            self.rules.insert(int(rest[0]) - 1, (chain, ' '.join(rest[1:])))
        else:                # -A CHAIN rule...
            self.rules.append(key)
        return result(0)


def applied(policy, firewall, database='/nonexistent/runtime.db'):
    with tempfile.TemporaryDirectory() as directory:
        path, report = Path(directory) / 'egress.json', Path(directory) / 'applied.json'
        if policy is not None:
            path.write_text(policy if isinstance(policy, str) else json.dumps(policy))
        original = network.POLICY, network.POLICY_REPORT, network.DATABASE
        network.POLICY, network.POLICY_REPORT, network.DATABASE = path, report, database
        try:
            return network.policy_apply(firewall), json.loads(report.read_text()) if report.exists() else None
        finally:
            network.POLICY, network.POLICY_REPORT, network.DATABASE = original


class PolicyTest(unittest.TestCase):
    def test_plans_are_exact_and_what_the_firewall_cannot_say_is_reported(self):
        with tempfile.TemporaryDirectory() as directory:
            database = Path(directory) / 'runtime.db'
            with sqlite3.connect(database) as db:
                db.execute('CREATE TABLE dns_cache (client TEXT, ip TEXT, name TEXT)')
                db.executemany('INSERT INTO dns_cache VALUES (?, ?, ?)', [('c1', '1.2.3.4', 'API.anthropic.com'),
                                                                         ('c1', '2001:db8::1', 'api.anthropic.com')])
                db.commit()
            # The resolver's own answer, IPv4 only, and never a name it did not see.
            self.assertEqual(network.resolved(['api.anthropic.com', 'never.test'], str(database)),
                             ({'api.anthropic.com': ['1.2.3.4/32']}, ['never.test']))
        self.assertEqual(network.resolved(['a.test'], '/nonexistent/runtime.db'), ({}, ['a.test']))


class ApplyTest(unittest.TestCase):
    def test_apply_keeps_network_pys_rules_replaces_its_own_and_appends_the_deny(self):
        firewall = Fake(present=[PRIVATE])
        policy = {'default': 'deny', 'rules': [{'action': 'allow', 'cidr': '1.2.3.4', 'ports': [443]}]}
        first, report = applied(policy, firewall)
        allowed = [('DOCKER-USER', f'-i br-raytace -d 1.2.3.4/32 -p {protocol} --dport 443 -j ACCEPT -m comment --comment {network.COMMENT}')
                   for protocol in ('tcp', 'udp')]
        # network.py's own reject stays; the deny is appended, below what it opened.
        self.assertEqual(sorted(firewall.rules), sorted([PRIVATE, DENY, *allowed]))
        self.assertEqual((first['installed'], report['installed'], report['rules']), (3, 3, 1))
        # Applying again replaces these rules instead of stacking a second set.
        second, _ = applied(policy, firewall)
        self.assertEqual((second['installed'], len(firewall.rules)), (3, 4))

    def test_what_the_firewall_cannot_say_exactly_is_reported(self):
        policy = {'default': 'deny', 'rules': [
            {'action': 'allow', 'cidr': {'raw': '93.184.216.0/24'}, 'ports': [443], 'label': 'example'},
            {'action': 'allow', 'cidr': '2001:db8::/32', 'label': 'v6'},
            {'action': 'allow', 'domain': 'x.test', 'label': 'x'},
        ]}
        text = json.dumps(policy)
        outcome, report = applied(text, Fake())
        # The IPv4 allow (both transports) plus the default deny; the IPv6 rule
        # and the unanswered name are reported, not guessed at.
        self.assertEqual((outcome['installed'], report['rules']), (3, 1))
        self.assertEqual([u['label'] for u in report['unsupported']], ['v6', 'x'])
        self.assertEqual(report['missing_hosts'], ['x.test'])
        # The file's sha, not the rules': a policy edited since is not this one.
        self.assertEqual(report['policy_sha'], network.hashlib.sha256(text.encode()).hexdigest())

    def test_without_a_policy_file_nothing_is_denied(self):
        firewall = Fake(present=[PRIVATE])
        self.assertEqual(applied(None, firewall), ({'policy': 'none', 'removed': 0, 'installed': 0}, None))
        self.assertEqual(firewall.rules, [PRIVATE])   # and what was there before stays


if __name__ == '__main__':
    unittest.main()
