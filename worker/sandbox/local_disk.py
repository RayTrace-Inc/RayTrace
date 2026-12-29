"""The disk all local sandboxes share, and the part of it they cannot take.

Only for the VM the CLI makes (projects.py): it changes a setting of the disk's
filesystem, which on any other host is not ours to change.

The recorder's database, Docker and RayTrace's own commands are on the same disk
as every sandbox's files. Without a reserve one sandbox could take the last
block, which stopped the others, the recording, and `sandbox destroy` too.
"""
import contextlib
import io
import json
import os
import re
import subprocess
import sys

MIB = 1024 ** 2
DISK = '/var/lib/docker'
KEPT = 256 * MIB          # what sandboxes cannot take
# ext4 lets one account use its reserve, and root by default. gVisor writes a
# sandbox's files as root, so it is given to an account nothing runs as. The
# host's own programs may still use it: they hold CAP_SYS_RESOURCE, and gVisor's
# file server does not.
KEEPER = 65533
NEW_SANDBOX = 1024 * MIB  # what a new sandbox needs, besides its project
TO_START = 32 * MIB       # what starting one writes inside it: hooks, settings


def available():
    """Bytes sandboxes can still write."""
    disk = os.statvfs(DISK)
    return disk.f_bavail * disk.f_frsize


def mounted(device, table='/proc/self/mountinfo'):
    """Where the disk `major:minor` is mounted, and with which options."""
    with open(table) as file:
        for line in file:
            before, _, after = line.partition(' - ')
            fields = before.split()
            if fields[2] == device and fields[3] == '/':
                return fields[4], after.split()[-1].split(',')
    raise ValueError(f'disk {device} is not mounted')


def keep(size=KEPT):
    """Keeps `size` bytes of the disk from sandboxes. Safe to repeat; a VM made
    before this, or a command cut off while room() lent some, is put right."""
    try:
        number = os.stat(DISK).st_dev
        name = f'{os.major(number)}:{os.minor(number)}'
        device = '/dev/block/' + name
        shown = subprocess.run(['tune2fs', '-l', device], check=True, capture_output=True, text=True).stdout
        def value(label):
            return int(re.search(rf'^{label}:\s+(\d+)', shown, re.M)[1])
        blocks = size // value('Block size')
        if (value('Reserved block count'), value('Reserved blocks uid')) != (blocks, KEEPER):
            subprocess.run(['tune2fs', '-r', str(blocks), '-u', str(KEEPER), device], check=True, capture_output=True)
        # The account is read when the disk is mounted, so this mount is told too.
        where, options = mounted(name)
        if f'resuid={KEEPER}' not in options:
            subprocess.run(['mount', '-o', f'remount,resuid={KEEPER}', where], check=True, capture_output=True)
    except (OSError, ValueError, TypeError, subprocess.SubprocessError) as error:
        # A sandbox works without it, as it did before.
        print(f'RayTrace: no disk space could be kept for the recorder ({error})', file=sys.stderr)


@contextlib.contextmanager
def room():
    """Lends a full disk's reserve, at most half, to what starting a sandbox
    writes inside it: someone must be able to open one to delete files."""
    if available() >= TO_START:
        yield
        return
    disk = os.statvfs(DISK)
    keep(max(KEPT // 2, min(KEPT, disk.f_bfree * disk.f_frsize - TO_START)))
    try:
        yield
    finally:
        keep()


def size_text(size):
    return f'{size / 1024 ** 3:.1f} GB' if size >= 1024 ** 3 else f'{size // MIB} MB'


def refuse_if_low(needs):
    """Ends here, with nothing made, when a new sandbox would not fit."""
    left = available()
    if left < NEW_SANDBOX + needs:
        sys.exit(f'RayTrace: The disk all local sandboxes share has {size_text(left)} left, and this one needs about '
                 f'{size_text(NEW_SANDBOX + needs)}. Nothing was created. Remove one you no longer need '
                 '(raytrace sandbox destroy <name>), or delete files inside one.')


def copied(request):
    """The bytes a branch copies from its parent, as far as `du` can tell."""
    parent = str(request.get('parent'))
    if not re.fullmatch(r'rt[pf]-[a-f0-9]{32}', parent):
        return 0   # the core refuses it
    volumes = ['workspace'] * (request.get('workspace_mode') != 'empty') + ['env'] * bool(request.get('inherit_env', True))
    total = 0
    for volume in volumes:
        try:
            shown = subprocess.run(['du', '-sk', f'{DISK}/volumes/{parent}-{volume}/_data'], capture_output=True, text=True, timeout=60).stdout
            total += int(shown.split()[0]) * 1024
        except (OSError, ValueError, IndexError, subprocess.SubprocessError):
            pass   # not there, or too slow to measure
    return total


def report(*_):
    disk = os.statvfs(DISK)
    print(json.dumps({'total_bytes': disk.f_blocks * disk.f_frsize, 'available_bytes': available()}))


def run(main, args):
    """The core's command line, with the disk looked after around it."""
    args = list(args)
    action = args[0] if args else None
    needs = 0
    if action == 'create' and '--needs' in args:   # the project's size, which the core has no use for
        at = args.index('--needs')
        needs = int(args[at + 1])
        del args[at:at + 2]
    if action in ('create', 'branch', 'start'):
        keep()
    if action == 'branch':
        # Read here to know what it copies, then handed on.
        request = sys.stdin.buffer.read(40 * MIB)
        sys.stdin = io.TextIOWrapper(io.BytesIO(request))
        try:
            needs = copied(json.loads(request))
        except (ValueError, AttributeError):
            pass   # the core says what is wrong with it
    if action in ('create', 'branch'):
        refuse_if_low(needs)
    lends = action in ('start', 'shell', 'enable-claude', 'set-token', 'set-guardrails')
    with room() if lends else contextlib.nullcontext():
        return main(extra_actions={'disk': report}, argv=args)
