"""A sandbox's own egress policy (#172), enforced in the VM's firewall.

The CLI parses `.raytrace/egress.yaml` (src/egress-policy.mjs) and hands it
over with `projects.py set-egress <id>`. It is kept here, root-only, and an
`enforce` policy becomes one iptables chain per sandbox, which DOCKER-USER
jumps to for traffic from that sandbox's address.

What the chain decides is what evaluate() decides, and what evaluateEgress()
in the CLI decides: rules in file order, the first that matches wins, then the
default. `allow` returns to DOCKER-USER, so network.py's rules still apply
after it; `deny` rejects. Destinations network.py already governs (private
ranges, the VM's services, the bridge) are returned to it first: a policy is
about the internet, and it can never open those or cut a sandbox off from
the bridge.

Only addresses can be enforced in a firewall. A rule that names a domain
cannot be, yet, so an `enforce` policy with one is refused rather than
installed in part: skipping it would change what every later rule means.
"""
import hashlib
import ipaddress
import json
import subprocess
from pathlib import Path

import network

POLICIES = Path('/var/lib/raytace/egress')
PREFIX = 'RT-EGRESS-'          # + 12 hex: iptables chain names stay under 29 characters
MAX_RULES = 200
PRIVATE = [ipaddress.ip_network(block) for block in network.REJECTED]


def chain(sid):
    return PREFIX + hashlib.sha256(sid.encode()).hexdigest()[:12]


def validate(sent):
    """The policy as the CLI sends it, checked and reduced to what is enforced:
    {mode, default, rules: [{action, cidr, ports, domain, label}]}. ValueError if invalid."""
    if not isinstance(sent, dict):
        raise ValueError('egress policy must be an object')
    mode = sent.get('mode', 'audit')
    default = sent.get('default', 'allow')
    if mode not in ('enforce', 'audit'):
        raise ValueError('egress policy: mode must be "enforce" or "audit"')
    if default not in ('allow', 'deny'):
        raise ValueError('egress policy: default must be "allow" or "deny"')
    rules = sent.get('rules') or []
    if not isinstance(rules, list) or len(rules) > MAX_RULES:
        raise ValueError(f'egress policy: rules must be a list of at most {MAX_RULES}')
    checked = []
    for rule in rules:
        if not isinstance(rule, dict) or rule.get('action') not in ('allow', 'deny'):
            raise ValueError('egress policy: each rule needs action "allow" or "deny"')
        domain = rule.get('domain') or None
        cidr = rule.get('cidr') or None
        if domain is None and cidr is None:
            raise ValueError('egress policy: each rule needs a domain or a cidr')
        if cidr is not None:
            try:
                cidr = str(ipaddress.IPv4Network(str(cidr), strict=False))
            except ValueError:
                raise ValueError(f'egress policy: invalid IPv4/CIDR "{str(cidr)[:60]}"') from None
        if domain is not None and (not isinstance(domain, str) or len(domain) > 253):
            raise ValueError('egress policy: invalid domain')
        ports = rule.get('ports')
        if ports is not None:
            if not isinstance(ports, list) or not ports or len(ports) > 32 or not all(
                    isinstance(port, int) and not isinstance(port, bool) and 0 < port < 65536 for port in ports):
                raise ValueError('egress policy: ports must be a list of 1-32 port numbers')
        checked.append({'action': rule['action'], 'cidr': cidr, 'ports': ports, 'domain': domain,
                        'label': str(rule.get('label') or cidr or domain)[:200]})
    if mode == 'enforce' and any(rule['domain'] for rule in checked):
        raise ValueError('egress policy: rules that name a domain cannot be enforced yet; '
                         'use IP/CIDR rules, or mode: audit to only record what would be blocked')
    return {'mode': mode, 'default': default, 'rules': checked}


def evaluate(policy, ip, port):
    """Whether an enforced `policy` blocks a connection to ip:port, and by which
    rule: (blocked, label). The same decision the compiled chain makes."""
    if not policy or policy.get('mode') != 'enforce':
        return False, None
    try:
        there = ipaddress.ip_address(ip)
    except ValueError:
        return False, None
    if there.version != 4 or any(there in block for block in PRIVATE):
        return False, None
    for rule in policy['rules']:
        if there not in ipaddress.IPv4Network(rule['cidr']):
            continue
        if rule['ports'] is not None and port not in rule['ports']:
            continue
        return rule['action'] == 'deny', rule['label']
    return policy['default'] == 'deny', 'default'


def compile_rules(policy):
    """The chain's rules (iptables arguments after `-A <chain>`), in order."""
    rules = [['-d', str(block), '-j', 'RETURN'] for block in PRIVATE]
    for rule in policy['rules']:
        target = ['-j', 'REJECT'] if rule['action'] == 'deny' else ['-j', 'RETURN']
        where = ['-d', rule['cidr']]
        if rule['ports'] is None:
            rules.append(where + target)
            continue
        for protocol in ('tcp', 'udp'):
            for port in rule['ports']:
                rules.append(where + ['-p', protocol, '--dport', str(port)] + target)
    rules.append(['-j', 'REJECT'] if policy['default'] == 'deny' else ['-j', 'RETURN'])
    return rules


def load(sid):
    try:
        return json.loads((POLICIES / (sid + '.json')).read_text())
    except (OSError, ValueError):
        return None


def save(sid, policy):
    """Keeps `policy` for the sandbox (None: forgets it)."""
    path = POLICIES / (sid + '.json')
    if policy is None:
        path.unlink(missing_ok=True)
        return
    POLICIES.mkdir(parents=True, exist_ok=True, mode=0o700)
    staged = POLICIES / (sid + '.new')
    staged.write_text(json.dumps(policy))
    staged.replace(path)


def iptables(*args, check=True):
    return subprocess.run(['iptables', *args], check=check, capture_output=True, text=True)


def reconcile(addresses):
    """Makes the firewall match the kept policies. `addresses` maps each running
    sandbox to its address; a sandbox with an enforced policy gets its chain and
    a jump for that address, and every other RayTrace egress chain and jump goes
    (a stopped sandbox's address can be handed to another). Returns the ids
    whose policy is enforced now."""
    wanted = {}
    for path in sorted(POLICIES.glob('*.json')) if POLICIES.is_dir() else []:
        sid = path.stem
        policy = load(sid)
        if policy and policy.get('mode') == 'enforce' and addresses.get(sid):
            wanted[chain(sid)] = (sid, addresses[sid], policy)
    for line in iptables('-S', 'DOCKER-USER').stdout.splitlines():
        if f'-j {PREFIX}' in line and line.startswith('-A '):
            iptables('-D', *line.split()[1:])
    for line in iptables('-S').stdout.splitlines():
        if line.startswith(f'-N {PREFIX}') and line.split()[1] not in wanted:
            iptables('-F', line.split()[1])
            iptables('-X', line.split()[1])
    for name, (sid, address, policy) in wanted.items():
        if iptables('-n', '-L', name, check=False).returncode:
            iptables('-N', name)
        iptables('-F', name)
        for rule in compile_rules(policy):
            iptables('-A', name, *rule)
        iptables('-I', 'DOCKER-USER', '1', '-i', 'br-raytace', '-s', f'{address}/32', '-j', name)
    return sorted(sid for sid, _, _ in wanted.values())
