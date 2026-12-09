"""Dedicated VM firewall: agent egress cannot reach private networks or VM services.

`policy_apply` puts `.raytrace/egress.yaml` in that chain too, so a denied destination
is refused before a packet leaves; what cannot be said exactly (IPv6, an unanswered
name) is reported, never guessed at.
"""
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import time

# Lima's user-mode network provides DNS at this address, and the Mac's model
# bridge behind it.
LIMA_HOST = '192.168.5.2'
# Elsewhere the sandbox manager reaches this host over SSH and listens on the
# sandbox network's own gateway (a reverse tunnel, see control_api.py)...
GATEWAY = '172.30.60.1'
# What sandboxes read as /etc/resolv.conf: the host's own forwarder (dns_forwarder.py) on
# their gateway, which writes down each lookup and sends it on to UPSTREAM.
RESOLV = Path('/etc/raytace/resolv.conf')
UPSTREAM = Path('/etc/raytace/upstream-dns')
# Where a sandbox may not connect: private, link-local and multicast ranges,
# and with them the VM's services and the cloud metadata server. engine.py
# reads this list to call a connection there refused, whatever the call returned.
REJECTED = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8',
            '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/4']
# The manager's bridge as sandboxes address it; projects.py puts it in their env.
BRIDGE = Path('/etc/raytace/bridge')
# A host layer may put a front before the bridge on the gateway (a port that
# forwards to it): it writes the front's port here, and sandboxes then address
# the front, while the bridge itself is kept in BRIDGE_UPSTREAM. engine.py
# counts both as RayTrace's own. The direct way stays open, for sandboxes
# made before the front.
BRIDGE_FRONT = Path('/etc/raytace/bridge-front')
BRIDGE_UPSTREAM = Path('/etc/raytace/bridge-upstream')
# The policy the CLI parsed, and the report of what the firewall took from it.
POLICY = Path('/etc/raytace/egress.json')
POLICY_REPORT = Path('/run/raytace/egress-applied.json')
DATABASE = '/var/lib/raytace/runtime.db'
COMMENT = 'raytace-egress-policy'


def run(*args):
    subprocess.run(args, check=True)


def resolver():
    """The resolver the host's forwarder sends sandboxes' lookups on to."""
    # RAYTACE_DNS is set once at setup (sudo drops it on later runs from
    # run.py), so the address already written wins after that. A cloud VM
    # sets a public resolver: its own DNS server is the metadata server
    # (169.254.169.254 on GCP), which the rules below must keep blocked.
    if os.environ.get('RAYTACE_DNS'):
        return os.environ['RAYTACE_DNS']
    if UPSTREAM.exists():
        return UPSTREAM.read_text().split()[0]
    # A host set up before the forwarder: its sandboxes asked the resolver themselves.
    if RESOLV.exists() and RESOLV.read_text().split()[1] != GATEWAY:
        return RESOLV.read_text().split()[1]
    return LIMA_HOST


def private_bridge():
    """...or, hosted, the control plane's bridge at its private address:port
    (RAYTACE_BRIDGE, set once at setup like RAYTACE_DNS, then kept in BRIDGE)."""
    if os.environ.get('RAYTACE_BRIDGE'):
        return os.environ['RAYTACE_BRIDGE']
    source = BRIDGE_UPSTREAM if BRIDGE_UPSTREAM.exists() else BRIDGE
    written = source.read_text().strip().removeprefix('http://') if source.exists() else ''
    return written if written and not written.startswith((LIMA_HOST + ':', GATEWAY + ':')) else None


def front_port():
    """The port of the front before the bridge, or None without one."""
    try:
        port = int(BRIDGE_FRONT.read_text().strip())
    except (OSError, ValueError):
        return None
    return port if 0 < port < 65536 and port != 53 else None


def write_bridge(direct):
    """Writes where sandboxes reach the bridge; the front's port when they reach it through one."""
    port = front_port()
    if port:
        BRIDGE_UPSTREAM.write_text(direct + '\n')
        BRIDGE.write_text(f'http://{GATEWAY}:{port}\n')
        return port
    BRIDGE_UPSTREAM.unlink(missing_ok=True)
    BRIDGE.write_text(f'http://{direct}\n')
    return None


def v4(item):
    """A range or address as iptables takes it, from the CLI's `{raw}` or text."""
    try:
        network = ipaddress.ip_network(str(item.get('raw') if isinstance(item, dict) else item), strict=False)
    except ValueError:
        return None
    return str(network) if network.version == 4 else None


def resolved(names, database=DATABASE):
    """The addresses the resolver saw each name answer with: {name: [ip/32]}."""
    found, missing = {}, []
    try:
        with sqlite3.connect(f'file:{database}?mode=ro', uri=True, timeout=30) as db:
            for name in sorted(set(names)):
                rows = db.execute('SELECT DISTINCT ip FROM dns_cache WHERE lower(name) = ?', (name.lower(),)).fetchall()
                found[name] = addresses = sorted({v4(ip) for ip in (row[0] for row in rows) if v4(ip)})
                if not addresses:
                    del found[name]
                    missing.append(name)
    except sqlite3.Error:
        missing = sorted(set(names))   # no database: nothing is known about any name
    return found, missing


def policy_apply(iptables=None):
    """Puts the policy file's rules in DOCKER-USER, replacing this module's own.

    `allow` becomes ACCEPT on what it names, on top so it may open what the
    private-range rejects close; `default: deny` appends a REJECT below the resolver
    and bridge opened above. The report names the file's sha."""
    iptables = iptables or (lambda *args: subprocess.run(['iptables', *args], capture_output=True, text=True))
    removed, ours = 0, lambda row: COMMENT in row and row.startswith('-A ')
    while line := next((row for row in iptables('-S', 'DOCKER-USER').stdout.splitlines() if ours(row)), None):
        iptables('-D', 'DOCKER-USER', *line.split()[2:])
        removed += 1
    POLICY_REPORT.unlink(missing_ok=True)   # in force only after this run writes it again
    if not POLICY.exists():
        return {'policy': 'none', 'removed': removed, 'installed': 0}
    raw = POLICY.read_bytes()
    policy = json.loads(raw)
    addresses_by_host, missing = resolved([r['domain'] for r in policy.get('rules', []) if r.get('domain')])
    unsupported, installed, applied_rules = [], 0, 0

    def add(*args):
        nonlocal installed
        args += ('-m', 'comment', '--comment', COMMENT)
        if iptables('-C', 'DOCKER-USER', *args).returncode:
            iptables('-I', 'DOCKER-USER', '1', *args)
            installed += 1

    for rule in policy.get('rules', []):
        ports = rule.get('ports') or ([rule['port']] if rule.get('port') else [])
        destinations = [v4(rule[key]) for key in ('cidr', 'ip') if rule.get(key) and v4(rule[key])]
        unsupported += [{'label': rule.get('label'), key: str(rule[key]), 'reason': 'not IPv4: not enforced'}
                        for key in ('cidr', 'ip') if rule.get(key) and not v4(rule[key])]
        if rule.get('domain'):
            seen = addresses_by_host.get(rule['domain']) or []
            destinations += seen
            if not seen:
                unsupported.append({'label': rule.get('label'), 'domain': rule['domain'],
                                    'reason': 'no address seen for this name yet: not enforced'})
        applied_rules += len(destinations)
        target = 'ACCEPT' if rule.get('action') == 'allow' else 'REJECT'
        for destination in destinations:
            # Both transports: a rule about a port is about whatever travels on it.
            for protocol in (['tcp', 'udp'] if ports else [None]):
                for port in (ports or [None]):
                    extra = ['-p', protocol, '--dport', str(port)] if protocol else []
                    add('-i', 'br-raytace', '-d', destination, *extra, '-j', target)
    if policy.get('default') == 'deny':
        args = ['-i', 'br-raytace', '-j', 'REJECT', '-m', 'comment', '--comment', COMMENT]
        if iptables('-C', 'DOCKER-USER', *args).returncode:
            iptables('-A', 'DOCKER-USER', *args)
            installed += 1
    report = {'default': policy.get('default'), 'missing_hosts': missing, 'unsupported': unsupported,
              'rules': applied_rules, 'removed': removed, 'installed': installed,
              'policy_sha': hashlib.sha256(raw).hexdigest(), 'applied_ms': int(time.time() * 1000)}
    POLICY_REPORT.parent.mkdir(parents=True, exist_ok=True)
    POLICY_REPORT.write_text(json.dumps(report))
    return report


if __name__ == '__main__':
    dns = resolver()
    UPSTREAM.write_text(dns + '\n')
    RESOLV.write_text(f'nameserver {GATEWAY}\n')
    if subprocess.run(['docker', 'network', 'inspect', 'raytace-egress'], stdout=subprocess.DEVNULL,
                      stderr=subprocess.DEVNULL).returncode:
        run('docker', 'network', 'create', '--driver=bridge', '--subnet=172.30.60.0/24',
            '--opt=com.docker.network.bridge.name=br-raytace', 'raytace-egress')
    def rule(chain, *args):
        if subprocess.run(['iptables', '-C', chain, *args], stderr=subprocess.DEVNULL).returncode:
            run('iptables', '-I', chain, '1', *args)
    for destination in REJECTED:
        rule('DOCKER-USER', '-i', 'br-raytace', '-d', destination, '-j', 'REJECT')
    rule('INPUT', '-i', 'br-raytace', '-j', 'REJECT')
    # Only DNS is exempted, and only at the host's forwarder on the gateway.
    # The rule that let sandboxes ask the resolver itself is taken away: a
    # lookup that went round the forwarder would be one nobody wrote down.
    for protocol in ['udp', 'tcp']:
        rule('INPUT', '-i', 'br-raytace', '-d', GATEWAY, '-p', protocol, '--dport', '53', '-j', 'ACCEPT')
        former = ['DOCKER-USER', '-i', 'br-raytace', '-d', dns, '-p', protocol, '--dport', '53', '-j', 'ACCEPT']
        if not subprocess.run(['iptables', '-C', *former], stderr=subprocess.DEVNULL).returncode:
            run('iptables', '-D', *former)
    # Only the authenticated model and transcript bridge. Its management API rejects this Host.
    bridge = private_bridge()
    if bridge:
        # Above the private-range rejects: this one address and port, nothing else on the VPC.
        address, port = bridge.rsplit(':', 1)
        rule('DOCKER-USER', '-i', 'br-raytace', '-d', address, '-p', 'tcp', '--dport', port, '-j', 'ACCEPT')
        direct = bridge
    elif dns == LIMA_HOST:
        rule('DOCKER-USER', '-i', 'br-raytace', '-d', LIMA_HOST,
             '-p', 'tcp', '--dport', '8799', '-j', 'ACCEPT')
        direct = f'{LIMA_HOST}:8799'
    else:
        rule('INPUT', '-i', 'br-raytace', '-d', GATEWAY,
             '-p', 'tcp', '--dport', '8799', '-j', 'ACCEPT')
        direct = f'{GATEWAY}:8799'
    front = write_bridge(direct)
    if front:
        rule('INPUT', '-i', 'br-raytace', '-d', GATEWAY, '-p', 'tcp', '--dport', str(front), '-j', 'ACCEPT')
    # The policy last: its allows sit above these rejects, its default deny below them.
    print(json.dumps(policy_apply()))
