// Local sandboxes from native Windows (#38, step 2): Lima has no Windows build,
// so it runs inside the WSL2 distribution and every limactl call goes through
// `wsl.exe -d <distribution> --exec <limactl> …`. The VM, ~/.lima and Lima
// itself live in the distribution; the CLI, proxy, dashboard and ~/.raytrace
// stay on Windows. That needs WSL's mirrored networking, so the sandbox's
// reports to 192.168.5.2:8799 reach the Windows proxy (doctor checks it).
//
// Windows paths never reach Lima as they are: the two limactl takes (the VM
// template and the sandbox source it copies in) are translated with the
// distribution's own `wslpath`. Projects, tokens and hooks already go over stdin.
import { spawnSync } from 'node:child_process';
import { decodeWsl } from './windows-wsl.mjs';

const WINDOWS_PATH = /^(?:[A-Za-z]:[\\/]|\\\\)/;
const exec = (distribution, argv) => ['-d', distribution, '--exec', ...argv];

/**
 * A Windows path as the distribution sees it (`D:\a b\c` → `/mnt/d/a b/c`).
 * `wslpath` drops a trailing `/.`, which `limactl copy -r dir/. vm:dest/` needs
 * (the folder's contents, not the folder), so that suffix is kept here.
 */
export function toWslPath(distribution, path, run = spawnSync) {
  const [, base, dot = ''] = /^(.*?)([\\/]\.)?$/.exec(path);
  const result = run('wsl.exe', exec(distribution, ['wslpath', '-u', base]), { timeout: 15000, windowsHide: true });
  const translated = result.error || result.status !== 0 ? '' : decodeWsl(result.stdout).trim();
  if (!translated.startsWith('/')) throw new Error(`Could not translate ${path} into a path inside ${distribution} (wslpath failed).`);
  return dot ? `${translated.replace(/\/$/, '')}/.` : translated;
}

/** wsl.exe's arguments for one limactl call, with Windows paths translated. */
export function wslLimaArgs(distribution, limactl, args, run = spawnSync) {
  return exec(distribution, [limactl, ...args.map((arg) => (WINDOWS_PATH.test(arg) ? toWslPath(distribution, arg, run) : arg))]);
}

// Read-only, one call: the distribution's CPU, its own limactl and RayTrace's, with versions.
const FIND = [
  'echo "arch=$(uname -m)"',
  'own=$(command -v limactl 2>/dev/null)',
  'echo "own=$own"',
  'if [ -n "$own" ]; then echo "ownver=$("$own" --version 2>/dev/null)"; fi',
  'managed="$HOME/.raytrace/lima/$1/bin/limactl"',
  'echo "managed=$managed"',
  'if [ -x "$managed" ]; then echo "managedver=$("$managed" --version 2>/dev/null)"; fi',
].join('; ');

const versionOf = (text) => /(\d+)\.(\d+)\.(\d+)/.exec(text ?? '')?.slice(1).map(Number) ?? null;
const atLeast = (have, want) => have[0] > want[0] || (have[0] === want[0] && have[1] >= want[1]);

/**
 * The limactl inside the distribution, as lima.mjs findLima() reports one:
 * the user's own when recent enough, else the one RayTrace downloaded there.
 * `binary` is a path inside the distribution. null when the distribution did not answer.
 */
export function findWslLima(distribution, { version, minimum, run = spawnSync }) {
  const probe = run('wsl.exe', exec(distribution, ['sh', '-c', FIND, 'sh', version]), { timeout: 30000, windowsHide: true });
  if (probe.error || probe.status !== 0) return null;
  const found = {};
  for (const line of decodeWsl(probe.stdout).split(/\r?\n/)) {
    const match = /^(arch|own|ownver|managed|managedver)=(.*)$/.exec(line);
    if (match) found[match[1]] = match[2].trim();
  }
  const base = { distribution, arch: found.arch };
  const own = versionOf(found.ownver);
  if (found.own && own && atLeast(own, minimum)) return { ...base, binary: found.own, version: own.join('.'), source: 'installed' };
  if (found.managed && versionOf(found.managedver)) return { ...base, binary: found.managed, version, source: 'managed', old: own?.join('.') };
  return { ...base, binary: null, old: own?.join('.') };
}

// Downloads, checks against the pinned SHA-256 and unpacks Lima inside the
// distribution, beside the final folder first, as downloadLima() does on the host.
const DOWNLOAD = [
  'set -e',
  'v=$1; name=$2; sum=$3',
  'dir="$HOME/.raytrace/lima/$v"; tmp="$dir.partial"',
  'rm -rf "$tmp"; mkdir -p "$tmp"',
  'url="https://github.com/lima-vm/lima/releases/download/v$v/lima-$v-$name.tar.gz"',
  'if command -v curl >/dev/null 2>&1; then curl -fsSL --max-time 300 -o "$tmp/lima.tar.gz" "$url"; '
    + 'elif command -v wget >/dev/null 2>&1; then wget -q -T 300 -O "$tmp/lima.tar.gz" "$url"; '
    + 'else echo "neither curl nor wget is installed" >&2; exit 4; fi',
  'if ! echo "$sum  $tmp/lima.tar.gz" | sha256sum -c - >/dev/null 2>&1; then rm -rf "$tmp"; echo "checksum mismatch" >&2; exit 3; fi',
  'tar -xzf "$tmp/lima.tar.gz" -C "$tmp"; rm "$tmp/lima.tar.gz"',
  'rm -rf "$dir"; mv "$tmp" "$dir"',
  '"$dir/bin/limactl" --version >/dev/null',
  'echo "$dir/bin/limactl"',
].join('\n');

/** Lima's Linux release, downloaded and checked inside the distribution. */
export function downloadWslLima(distribution, { version, release, say, run = spawnSync }) {
  if (!release) throw new Error(`RayTrace has no Lima release for this distribution's CPU; install Lima in ${distribution} yourself: https://lima-vm.io/docs/installation/`);
  const [name, sha256] = release;
  say(`Downloading Lima ${version} for ${name} into ${distribution}...`);
  const result = run('wsl.exe', exec(distribution, ['sh', '-c', DOWNLOAD, 'sh', version, name, sha256]), { timeout: 360000, windowsHide: true });
  const error = decodeWsl(result.stderr).trim();
  if (result.status === 3) throw new Error('The Lima download did not match its pinned checksum, so it was not used. Install Lima yourself: https://lima-vm.io/docs/installation/');
  if (result.error || result.status !== 0) {
    throw new Error(`Could not download Lima into ${distribution}${error ? `: ${error.split('\n').slice(-3).join(' ')}` : ''}. Check its network, or install Lima there yourself: https://lima-vm.io/docs/installation/`);
  }
  const binary = decodeWsl(result.stdout).trim().split(/\r?\n/).pop();
  say(`Lima ${version} is in ${binary.replace(/\/bin\/limactl$/, '')} (inside ${distribution})`);
  return { distribution, binary, version, source: 'managed' };
}

/** How a user runs this limactl by hand, for recovery advice. */
export const wslLimaCommand = ({ distribution, binary }) => `wsl -d ${/\s/.test(distribution) ? `"${distribution}"` : distribution} --exec ${binary}`;
