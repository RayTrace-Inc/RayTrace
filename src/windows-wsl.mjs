import { spawnSync } from 'node:child_process';

export const GUIDE = 'https://github.com/RayTrace-Inc/RayTrace/blob/main/docs/windows.md';

// WSL writes UTF-16LE even when redirected, often without a byte-order mark.
export function decodeWsl(buffer) {
  if (!buffer) return '';
  if (typeof buffer === 'string') return buffer.replace(/\0/g, '').replace(/^\uFEFF/, '');
  const bytes = Buffer.from(buffer);
  const utf16 = (bytes[0] === 0xff && bytes[1] === 0xfe) || bytes.includes(0);
  return bytes.toString(utf16 ? 'utf16le' : 'utf8').replace(/\0/g, '').replace(/^\uFEFF/, '');
}

/** WSL's final column is numeric across locales; ignore its localized header. */
export function parseWslDistributions(output) {
  const entries = [];
  for (const line of decodeWsl(output).split(/\r?\n/)) {
    const match = line.match(/^\s*(\*)?\s*(\S(?:.*?\S)?)\s{2,}\S+(?:\s+\S+)*?\s{2,}([12])\s*$/);
    if (match && !/^docker-desktop(?:-data)?$/i.test(match[2])) entries.push({ name: match[2], version: Number(match[3]), default: Boolean(match[1]) });
  }
  return entries;
}

const NO_DISTRO_ADVICE = {
  detail: 'No usable Linux distribution detected.',
  fix: `Install Ubuntu with wsl --install -d Ubuntu, then run RayTrace inside it. See ${GUIDE}`,
};

/** Read-only diagnostics. A failed WSL command is not treated as an empty list. */
export function windowsWslAdvice(run = spawnSync) {
  const list = run('wsl.exe', ['--list', '--verbose'], { timeout: 10000, windowsHide: true });
  const output = `${decodeWsl(list.stdout)}\n${decodeWsl(list.stderr)}`;
  // WSL exits non-zero when installed with zero distributions; detect that explicitly.
  if (!list.error && /has no installed distributions/i.test(output)) return { ...NO_DISTRO_ADVICE };
  if (list.error || list.status !== 0) return {
    detail: 'WSL distributions could not be listed.',
    fix: `Run wsl --status and follow its instructions; if WSL is missing, run wsl --install in an administrator PowerShell. See ${GUIDE}`,
  };
  const distributions = parseWslDistributions(list.stdout);
  // The default distribution when it is WSL2 (what a bare `wsl` opens), else the first WSL2 one.
  const ready = distributions.find((item) => item.version === 2 && item.default) ?? distributions.find((item) => item.version === 2);
  if (ready) return { distribution: ready.name, detail: `WSL2 distribution detected: ${ready.name}.`, fix: `Run RayTrace inside that distribution; see ${GUIDE}` };
  if (distributions.length) return { detail: 'No WSL2 distribution detected.', fix: `Convert a distribution with wsl --set-version <distribution> 2, or install Ubuntu with wsl --install -d Ubuntu. See ${GUIDE}` };
  return { ...NO_DISTRO_ADVICE };
}

// Debian/Ubuntu package with qemu-system-<uname -m>; ARM's aarch64 binary comes with qemu-system-arm.
const QEMU_PACKAGE = { x86_64: 'qemu-system-x86', aarch64: 'qemu-system-arm' };

// Read-only, one call: what a local sandbox needs inside the distribution.
const PROBE = [
  // One name per lookup: dash's `command -v a b` stops after the first name.
  'm=$(uname -m)',
  'echo "arch=$m"',
  'echo "qemu=$(command -v qemu-system-$m 2>/dev/null)"',
  'if [ ! -e /dev/kvm ]; then echo kvm=missing; elif [ -r /dev/kvm ] && [ -w /dev/kvm ]; then echo kvm=ok; else echo kvm=denied; fi',
  'echo "network=$(wslinfo --networking-mode 2>/dev/null)"',
  'l=$(command -v limactl 2>/dev/null || ls -d $HOME/.raytrace/lima/*/bin/limactl 2>/dev/null | tail -n 1)',
  'echo "lima=$l"',
].join('; ');

export function parseWslProbe(output) {
  const found = {};
  for (const line of decodeWsl(output).split(/\r?\n/)) {
    const match = line.match(/^(arch|qemu|kvm|network|lima)=(.*)$/);
    if (match) found[match[1]] = match[2].trim();
  }
  return found;
}

/**
 * Inside the WSL2 distribution, what a local sandbox needs there: QEMU,
 * /dev/kvm, the networking mode and Lima. Rows as in lima.mjs checks(), each
 * failing one with the command that fixes it.
 */
export function wslPreflight(distribution, run = spawnSync) {
  const shell = `wsl -d "${distribution}"`;
  // --exec: `wsl -- cmd` hands cmd to the login shell first, which would expand the probe's $ itself.
  const probe = run('wsl.exe', ['-d', distribution, '--exec', 'sh', '-c', PROBE], { timeout: 30000, windowsHide: true });
  const found = probe.error || probe.status !== 0 ? null : parseWslProbe(probe.stdout);
  if (!found || !('kvm' in found)) {
    return [{ ok: null, label: 'wsl checks', detail: `${distribution} did not answer; its requirements were not checked`, fix: `open it once (${shell}) and run raytrace doctor again` }];
  }
  const rows = [];
  rows.push(found.qemu
    ? { ok: true, label: 'wsl qemu', detail: found.qemu }
    : { ok: false, label: 'wsl qemu', detail: `QEMU not found in ${distribution}`, fix: `${shell} -- sudo apt install -y ${QEMU_PACKAGE[found.arch] ?? 'qemu-system'} qemu-utils` });
  if (found.kvm === 'ok') rows.push({ ok: true, label: 'wsl kvm', detail: '/dev/kvm' });
  else if (found.kvm === 'denied') rows.push({ ok: false, label: 'wsl kvm', detail: `no access to /dev/kvm in ${distribution}`, fix: `in ${distribution} (${shell}), run sudo usermod -aG kvm $USER; then wsl --shutdown` });
  else rows.push({ ok: null, label: 'wsl kvm', detail: `no /dev/kvm in ${distribution}: the VM will be very slow (needs Windows 11 and virtualization turned on)` });
  // The sandbox reports to 192.168.5.2:8799, the localhost of wherever Lima runs.
  // Under NAT, WSL's localhost is not Windows': fine with RayTrace run inside WSL,
  // not for the Windows CLI's own proxy.
  if (found.network === 'mirrored') rows.push({ ok: true, label: 'wsl networking', detail: 'mirrored: WSL and Windows share localhost' });
  else {
    rows.push({ ok: null, label: 'wsl networking', detail: found.network
      ? `${found.network}: run RayTrace inside ${distribution}; the Windows proxy is not reachable from there`
      : 'mode unknown (wslinfo missing; wsl --update)',
    fix: 'to share localhost with Windows, add networkingMode=mirrored under [wsl2] in %UserProfile%\\.wslconfig, then wsl --shutdown' });
  }
  rows.push(found.lima
    ? { ok: true, label: 'wsl lima', detail: found.lima }
    : { ok: null, label: 'wsl lima', detail: `not installed in ${distribution}; RayTrace downloads it there on the first \`raytrace sandbox create --local\`` });
  return rows;
}
