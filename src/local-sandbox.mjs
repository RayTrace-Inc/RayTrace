// `raytrace sandbox … --local`: sandboxes on this machine, in a Lima Linux VM.
//
// Your project never leaves the machine. The VM runs each sandbox as a Docker
// container under gVisor; the collector beside it (worker/sandbox) records the
// commands, files and connections it makes, independently of the agent, and the
// dashboard shows them, read from the evidence viewer. Claude Code sends
// transcripts and Codex sends submitted prompts to this CLI's proxy through
// the sandbox bridge (proxy/sandbox-bridge.mjs), so their sessions show locally.
//
// Lima picks the VM type for the host: macOS and Linux work; Windows is
// experimental. Sign in to Claude Code or Codex inside the sandbox: no key is
// passed in from here.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, posix } from 'node:path';
import { AGENTS } from './agents.mjs';
import { paths } from './paths.mjs';
import { portInUse, runningPid, start as startProxy, stop as stopProxy } from './proxy-process.mjs';
import { formatAge } from './text-safe.mjs';
import { bridgePortOf, portOf, readConfig } from './config.mjs';
import { ensureToken } from '../proxy/local-token.mjs';
import { viewerTokenFor } from '../proxy/request-policy.mjs';
import { LIMA_VERSION, canDownload, checks, downloadLima, findLima } from './lima.mjs';
import { crowding, DEFAULT_LOCAL_SIZE, DEFAULT_VM, describeSize, hostLeft, lowDisk, sizeFlags, vmFlags, vmFor } from './local-size.mjs';
import { maybeStarPrompt } from './star.mjs';
import { beginResize, endResize, failResize, noteResize, resizeState, settingsAreBack } from './vm-resize.mjs';
import { SANDBOX_HOME, filePolicyForProject } from './file-policy-enforce.mjs';
import { connectScript, localRepo } from './github.mjs';
import { formatSandboxSessionId } from '../proxy/sandbox-session.mjs';

const say = (line = '') => console.log(line);
const VM = 'raytrace';
const ID = /^rtp-[a-f0-9]{32}$/;
// How a local sandbox is named on the command line: unique among them.
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SOURCE = join(paths.root, 'worker', 'sandbox');
const HOOK = join(SOURCE, 'claude-hook.mjs');
const REGISTRY = join(paths.home, 'sandboxes.json');
// Where the proxy keeps each sandbox's copy of its Claude Code transcripts,
// and where the first local sandboxes' bridge kept them.
const transcripts = (id) => join(paths.home, 'claude-code', id);
const earlierTranscripts = (id) => join(paths.home, 'sandboxes', id, 'claude');
// Logs kept when a sandbox is destroyed without them.
const ARCHIVE = join(paths.home, 'archive');
// What the VM's setup was last run from; a CLI upgrade that changes it runs setup again.
const SETUP_MARK = '/etc/raytace/cli-setup';
// Lima's and the VM setup's own output, which is long: shown only when a step fails.
const VM_LOG = join(paths.logs, 'sandbox-vm.log');

/** Local sandboxes this CLI made: id → {name, root, token, created}. */
export function registry() {
  let text;
  try { text = readFileSync(REGISTRY, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error(`Cannot read local sandbox registry ${REGISTRY}: ${error.message}`, { cause: error });
  }
  try {
    const boxes = JSON.parse(text);
    if (!boxes || typeof boxes !== 'object' || Array.isArray(boxes)) throw new Error('expected an object');
    return boxes;
  } catch (error) {
    throw new Error(`Invalid local sandbox registry ${REGISTRY}; restore it from a backup before continuing.`, { cause: error });
  }
}
function save(boxes) {
  mkdirSync(paths.home, { recursive: true });
  const temporary = `${REGISTRY}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(boxes, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, REGISTRY);
  } finally {
    rmSync(temporary, { force: true });
  }
}
const byName = (boxes, name) => Object.keys(boxes).find((id) => boxes[id].name === name);
export function resolveLocalSandboxId(ref, boxes = registry()) {
  return ref && Object.hasOwn(boxes, ref) ? ref : byName(boxes, ref);
}
/** Whether a sandbox id or name is one of this machine's local sandboxes. */
export const isLocal = (ref) => Boolean(ref && resolveLocalSandboxId(ref));

let lima = null;
/** The limactl to run: the user's own Lima, or the one RayTrace downloaded. */
function limactlBinary() {
  lima ??= findLima()?.binary;
  if (!lima) throw new Error('Lima is not set up. `raytrace sandbox create --local` sets it up; `raytrace doctor` says what is missing.');
  return lima;
}

const tail = (file, lines = 25) => { try { return readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines).join('\n'); } catch { return ''; } };

/**
 * Runs limactl. `inherit` gives it the terminal (a shell); `log` sends its
 * output to the VM log instead, and on failure shows the log's last lines.
 */
function limactl(args, { input, inherit = false, log = false, check = true } = {}) {
  let fd = null;
  if (log) {
    mkdirSync(paths.logs, { recursive: true });
    fd = openSync(VM_LOG, 'a');
    writeFileSync(fd, `\n=== ${new Date().toISOString()} limactl ${args.join(' ')} ===\n`);
  }
  let result;
  try {
    result = spawnSync(limactlBinary(), args, {
      input, stdio: inherit ? 'inherit' : [input === undefined ? 'ignore' : 'pipe', fd ?? 'pipe', fd ?? 'pipe'],
      encoding: inherit || log ? undefined : 'utf8', maxBuffer: 64 * 1024 * 1024,
    });
  } finally { if (fd !== null) closeSync(fd); }
  if (result.error) throw result.error;
  if (check && result.status !== 0) {
    const detail = log ? `${tail(VM_LOG)}\n(full log: ${VM_LOG})` : String(result.stderr ?? '').trim().split('\n').slice(-6).join('\n');
    throw new Error(`limactl ${args[0]} failed${detail ? `:\n${detail}` : ''}`);
  }
  return result;
}

/** A command in the VM as root: projects.py and setup.py run there. */
export const inVm = (args, options) => limactl(['shell', '--workdir', '/', VM, 'sudo', ...args], options);
const projects = (args, options) => {
  try { return inVm(['python3', '/opt/raytace/projects.py', ...args], options); } catch (error) {
    // Refused for want of disk space (local_disk.py): its own words, not a failed command's.
    const refused = /^RayTrace: (The disk all local sandboxes share .*)$/m.exec(error.message);
    throw refused ? new Error(refused[1], { cause: error }) : error;
  }
};

/** Removes the RayTrace VM and every local sandbox in it; false when there was none. */
export function deleteVm() {
  if (!findLima()?.binary || !vmStatus()) return false;
  limactl(['delete', '--force', VM], { log: true });
  return true;
}

export function vmStatus() {
  const listed = limactl(['list', '--format', '{{.Name}} {{.Status}}']).stdout;
  const line = listed.split('\n').find((row) => row.split(' ')[0] === VM);
  return line ? line.split(' ')[1] : null;
}

/** The VM's cores and memory; lima.yaml's when Lima does not say. */
function vmSize() {
  const listed = limactl(['list', '--format', '{{.Name}} {{.CPUs}} {{.Memory}}']).stdout;
  const [, cpus, bytes] = (listed.split('\n').find((row) => row.split(' ')[0] === VM) ?? '').split(' ').map(Number);
  return cpus > 0 && bytes > 0 ? { cpus, memoryMib: Math.round(bytes / 1048576) } : DEFAULT_VM;
}

/** Where Lima keeps the VM's settings. */
function vmConfigFile() {
  const listed = limactl(['list', '--format', '{{.Name}} {{.Dir}}']).stdout;
  const line = listed.split('\n').find((row) => row.startsWith(`${VM} `));
  if (!line) throw new Error(`Lima does not say where the RayTrace VM "${VM}" is kept.`);
  return join(line.slice(VM.length + 1).trim(), 'lima.yaml');
}

/** Says so when the running sandboxes could together outgrow the VM. Never fails what it follows. */
function warnIfCrowded() {
  try {
    const running = JSON.parse(projects(['list']).stdout || '[]').filter((box) => box.status === 'running');
    const warning = crowding(running.map((box) => box.memory_bytes), vmSize());
    if (warning) say(`Note: ${warning}`);
  } catch { /* the sandbox is up; this is only advice */ }
}

/** Says so when the disk the sandboxes share is running out. */
function warnIfDiskLow() {
  try {
    const warning = lowDisk(JSON.parse(projects(['disk']).stdout).available_bytes);
    if (warning) say(`Note: ${warning}`);
  } catch { /* only advice */ }
}

/** Every file setup.py installs from (the core/ package too), by path from SOURCE, sorted. */
export function setupFiles(folder = SOURCE, prefix = '') {
  const found = [];
  for (const entry of readdirSync(join(folder, prefix), { withFileTypes: true })) {
    // A __pycache__ or cache left by running the tests there is no part of what is installed.
    if (entry.name.startsWith('.') || entry.name === '__pycache__') continue;
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...setupFiles(folder, path));
    else if (entry.isFile()) found.push(path);
  }
  return found.sort();
}

/** This CLI's package version, which is the sandbox core's. */
export const packageVersion = () => JSON.parse(readFileSync(join(paths.root, 'package.json'), 'utf8')).version;

export function setupVersion(folder = SOURCE) {
  const hash = createHash('sha256');
  for (const path of setupFiles(folder)) hash.update(path).update(readFileSync(join(folder, path)));
  return hash.digest('hex').slice(0, 16);
}

const VM_SETUP_TIMEOUT_MS = 15 * 60 * 1000;
const PROGRESS_INTERVAL_MS = 20_000;

const STAGE_PATTERNS = [
  [/download(?:ing)?\s+(?:the\s+)?image|attempting to download/i, 'downloading base Ubuntu image'],
  [/converting.*disk|creating instance|starting.*vm/i, 'preparing VM disk and instance'],
  [/waiting for (?:ssh|the essential requirement|hostagent)/i, 'booting VM and waiting for SSH'],
  [/cloud-init|user-data|provision/i, 'running initial VM provisioning'],
  [/gvisor|runsc/i, 'installing gVisor runtime in VM'],
  [/docker|pulling|building/i, 'building local sandbox image'],
];

/** Maps a raw Lima/setup log line to a short milestone label, or null. */
export function vmProgressStage(line) {
  const text = String(line ?? '').trim();
  if (!text) return null;
  for (const [pattern, label] of STAGE_PATTERNS) {
    if (pattern.test(text)) return label;
  }
  return null;
}

/** The names of this machine's local sandboxes, whose files are in the VM. */
function sandboxesInVm() {
  try { return Object.values(registry()).map((box) => box.name); } catch { return ['every local sandbox']; }
}

/** Builds an actionable recovery error when VM setup or startup fails or hangs.
 * `sandboxes` are those deleting the VM would delete. */
export function formatVmSetupError({ action = 'start', vmName = VM, status = null, logFile = VM_LOG, limactlCmd = 'limactl', detail = '', timedOut = false, sandboxes = [] } = {}) {
  const header = status === 'Broken'
    ? `The RayTrace VM "${vmName}" is in a broken state from an incomplete setup.`
    : timedOut
      ? `Setting up the RayTrace VM "${vmName}" timed out during ${action}.`
      : `Could not ${action} the RayTrace VM "${vmName}".`;
  const lines = [header];
  if (detail) lines.push(detail);
  const reset = `${limactlCmd.includes(' ') ? JSON.stringify(limactlCmd) : limactlCmd} delete --force ${vmName}`;
  lines.push(
    '',
    'Next steps:',
    `  1. Inspect logs: ${logFile}`,
    '  2. Check host & VM status: raytrace doctor',
  );
  if (status && status !== 'Running') {
    if (!sandboxes.length) lines.push(`  3. Reset the half-created VM and retry: ${reset} && raytrace sandbox create --local`);
    else {
      lines.push(
        '  3. Fix the cause and run the command again. Do not delete the VM: your sandboxes and their files are in it.',
        '',
        `Only as a last resort, this deletes the VM and every file in ${sandboxes.join(', ')}:`,
        `  ${reset}`,
      );
    }
  }
  return lines.join('\n');
}

function runLimaWithProgress(args, { stepLabel, timeoutMs = VM_SETUP_TIMEOUT_MS, intervalMs = PROGRESS_INTERVAL_MS, log = say } = {}) {
  mkdirSync(paths.logs, { recursive: true });
  appendFileSync(VM_LOG, `\n=== ${new Date().toISOString()} limactl ${args.join(' ')} ===\n`);
  const binary = limactlBinary();
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const started = Date.now();
    let lastStage = null;
    let partial = '';
    let timedOut = false;

    const reportElapsed = (stage = lastStage) => {
      const secs = Math.max(1, Math.round((Date.now() - started) / 1000));
      log(`  ... ${stepLabel}${stage ? `: ${stage}` : ''} (${secs}s)`);
    };

    const handleChunk = (chunk) => {
      const text = chunk.toString('utf8');
      appendFileSync(VM_LOG, text);
      partial += text;
      const parts = partial.split(/\r?\n/);
      partial = parts.pop() ?? '';
      for (const row of parts) {
        const stage = vmProgressStage(row);
        if (stage && stage !== lastStage) {
          lastStage = stage;
          reportElapsed(stage);
        }
      }
    };

    child.stdout.on('data', handleChunk);
    child.stderr.on('data', handleChunk);
    const heartbeat = setInterval(() => reportElapsed(), intervalMs);
    heartbeat.unref?.();
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 3000).unref?.();
    }, timeoutMs);
    timer.unref?.();

    const finish = (err, code) => {
      clearInterval(heartbeat);
      clearTimeout(timer);
      if (partial) appendFileSync(VM_LOG, `${partial}\n`);
      if (err) return reject(err);
      if (!timedOut && code === 0) return resolve();
      let currentStatus = null;
      try { currentStatus = vmStatus(); } catch { /* leave null */ }
      reject(new Error(formatVmSetupError({
        action: args[0] || 'setup',
        vmName: VM,
        status: currentStatus,
        logFile: VM_LOG,
        limactlCmd: binary,
        detail: tail(VM_LOG),
        timedOut,
        sandboxes: sandboxesInVm(),
      })));
    };

    child.on('error', (error) => finish(error, 1));
    child.on('close', (code) => finish(null, code ?? 1));
  });
}

/** The sandboxes and Playground replays running in the VM: id, and the name the user knows. */
function runningNow() {
  const boxes = registry();
  return JSON.parse(projects(['list']).stdout || '[]').filter((box) => box.status === 'running')
    .map((box) => ({ id: box.id,
      name: boxes[box.id]?.name ?? (box.fork_of ? `a Playground replay of ${boxes[box.fork_of]?.name ?? 'a sandbox'}` : box.id) }));
}

const namesOf = (running) => running.map((box) => box.name).join(', ');

/**
 * Makes the existing VM as big as `target`, and starts it. Lima changes a VM only
 * while it is stopped, which stops every sandbox in it, so with any running this
 * needs a yes: --resize-vm, or the answer to a question. If the VM cannot be
 * changed or does not start that big, it gets its former settings back.
 * No other command uses the VM meanwhile (vm-resize.mjs).
 */
export async function growVm(target, { resizeVm = false, confirm = null, interactive = () => false } = {}) {
  const agreed = new Set();
  for (;;) {
    const running = vmStatus() === 'Running' ? runningNow() : [];
    if (!resizeVm && running.some((box) => !agreed.has(box.id))) {
      const why = `This size needs a larger RayTrace VM (${describeSize(target)}). ${hostLeft(target).text} Changing it restarts the VM, which stops: ${namesOf(running)}. Their files are kept.`;
      if (!confirm || !interactive()) throw new Error(`${why}\nNo sandbox was created. To go ahead, run the same command with --resize-vm.`);
      if (agreed.size) say('Another sandbox has started since you were asked.');
      if (!(await confirm(`${why} Continue?`, false))) throw new Error('Not created; the VM and its sandboxes are unchanged.');
      for (const box of running) agreed.add(box.id);
    }
    if (!beginResize(paths.home)) throw new Error(BUSY);
    let done = false;
    try {
      // The question can wait for minutes: all that follows is read again, now that nobody else can change it.
      const status = vmStatus();
      const now = status === 'Running' ? runningNow() : [];
      if (!resizeVm && now.some((box) => !agreed.has(box.id))) continue;
      await resize(target, status, now);
      done = true;
      return;
    } finally { (done ? endResize : failResize)(paths.home); }
  }
}

const BUSY = 'Another raytrace command is changing the size of the RayTrace VM, which restarts it. Run this again when that is done.';

/** growVm's own work, once everything in the VM may be stopped. */
async function resize(wanted, status, running) {
  const before = vmSize();
  // Another command may have made it larger in the meantime; it is never made smaller.
  const target = { cpus: Math.max(before.cpus, wanted.cpus), memoryMib: Math.max(before.memoryMib, wanted.memoryMib) };
  const left = hostLeft(target);
  // Read while nothing has been touched: without it there is no way back.
  const configFile = vmConfigFile();
  const config = readFileSync(configFile, 'utf8');
  const wasRunning = status === 'Running';
  if (wasRunning && target.cpus === before.cpus && target.memoryMib === before.memoryMib) return;
  noteResize(paths.home, { configFile, config, stopped: running.map((box) => box.name) });
  say(`${wasRunning ? 'Restarting' : 'Starting'} the RayTrace VM with ${describeSize(target)}. ${left.text}`);
  if (wasRunning) {
    await runLimaWithProgress(['stop', VM], { stepLabel: 'VM stop' });
    if (running.length) say(`Stopped with it: ${namesOf(running)}. Start one again with: raytrace sandbox start <name>`);
  }
  try {
    limactl(['edit', '--tty=false', ...vmFlags(target), VM], { log: true });
    await runLimaWithProgress(['start', '--tty=false', VM], { stepLabel: 'VM startup' });
  } catch {
    // Not the error's own text: it advises on a VM that will not start, and this one should again.
    const reason = tail(VM_LOG, 6);
    say(`The VM did not start with ${describeSize(target)}. Putting back ${describeSize(before)}...`);
    const outcome = await restoreVm(configFile, config, wasRunning);
    throw new Error(`The RayTrace VM could not be given ${describeSize(target)}:\n${reason}\n(full log: ${VM_LOG})\n\n`
      + `No sandbox was created. ${outcome}`
      + (running.length ? `\nThe attempt stopped: ${namesOf(running)}. What ran in them has ended; their files are kept. Start one again with: raytrace sandbox start <name>` : ''));
  }
}

/**
 * Before the VM is used: refuses while another command is changing its size, and
 * puts right what a command that was killed doing so left behind.
 */
async function settleResize() {
  const left = resizeState(paths.home);
  if (!left) return;
  if (left.active) throw new Error(BUSY);
  // Running: it came up, or was never stopped. Otherwise the size may be why it is down.
  // After a start that failed Lima can say Running too, so then the VM itself is asked.
  const status = vmStatus();
  const up = status === 'Running' && !(left.failed && inVm(['true'], { check: false }).status !== 0);
  if (left.config && status && !up) {
    const outcome = await restoreVm(left.configFile, left.config, false);
    // The record is all there is to restore from: kept until it has been.
    if (!settingsAreBack(left)) throw new Error(outcome);
    say(`A command that was making the RayTrace VM larger did not finish. ${outcome}`);
  }
  if (left.stopped?.length) say(`It may have stopped: ${left.stopped.join(', ')}. Start one again with: raytrace sandbox start <name>`);
  endResize(paths.home);
}

/** Gives the VM the settings it had, and starts it when it was running. Says how that went; never throws. */
async function restoreVm(configFile, config, start) {
  try {
    // A start that hung can leave it half up, and Lima reads its settings only at the next start.
    if (vmStatus() !== 'Stopped') limactl(['stop', '--force', VM], { log: true });
    // Moved into place whole: a write cut short would leave the VM without settings.
    writeFileSync(`${configFile}.raytrace`, config);
    renameSync(`${configFile}.raytrace`, configFile);
    if (!start) return 'The VM has its former size again.';
    await runLimaWithProgress(['start', '--tty=false', VM], { stepLabel: 'VM startup' });
    return 'The VM is running again with its former size.';
  } catch {
    if (!settingsAreBack({ configFile, config })) {
      return `The VM's former size could not be put back (log: ${VM_LOG}). The former settings are saved, and the next command that uses the VM tries again. `
        + 'Do not delete the VM: the files of your local sandboxes are still in it.';
    }
    return `The VM could not be started again with its former size either (log: ${VM_LOG}). `
      + 'Do not delete it: the files of your local sandboxes are still in it. `raytrace doctor` checks this machine.';
  }
}

/** The VM up, with gVisor, the collector and the sandbox image as this CLI ships
 * them, and big enough for a sandbox of `size` when one is given. */
async function ensureVm({ size = null, ...asking } = {}) {
  await settleResize();
  const status = vmStatus();
  if (status === 'Broken') {
    throw new Error(formatVmSetupError({
      action: 'start',
      vmName: VM,
      status,
      logFile: VM_LOG,
      limactlCmd: limactlBinary(),
      sandboxes: sandboxesInVm(),
    }));
  }
  const target = size ? vmFor(size, status ? vmSize() : DEFAULT_VM) : null;
  if (target && status) {
    await growVm(target, asking);
  } else if (!status) {
    const left = hostLeft(target ?? DEFAULT_VM);
    if (left.little) say(`Note: ${left.text}`);
    say(`Creating the RayTrace VM "${VM}" (first time only: downloads Ubuntu and sets up the VM, a few minutes; log: ${VM_LOG})...`);
    await runLimaWithProgress(['start', '--name', VM, '--tty=false', ...(target ? vmFlags(target) : []), join(SOURCE, 'lima.yaml')], { stepLabel: 'VM creation' });
  } else if (status !== 'Running') {
    say(`Starting the RayTrace VM "${VM}" (status: ${status})...`);
    await runLimaWithProgress(['start', '--tty=false', VM], { stepLabel: 'VM startup' });
  }
  const version = setupVersion();
  const installed = inVm(['cat', SETUP_MARK], { check: false }).stdout?.trim();
  if (installed !== version) await installInVm(version);
  // Through stdin: arguments are visible to every account in `ps`. Written each
  // time, so a new token or a rebuilt VM never leaves the viewer locked.
  // one-owner: every sandbox in this VM is this person's, so the recorder may say
  // how many ran at once (collector.py ONE_OWNER).
  inVm(['sh', '-c', 'umask 077; : > /etc/raytace/one-owner; cat > /etc/raytace/viewer-token'], { input: `${viewerTokenFor(ensureToken(paths.home))}\n` });
}

async function installInVm(version) {
  say(`Installing gVisor, the evidence collector and the sandbox image in the VM (a few minutes; progress in ${VM_LOG})...`);
  inVm(['rm', '-rf', '/tmp/raytrace-sandbox-source']);
  limactl(['shell', '--workdir', '/', VM, 'mkdir', '-p', '/tmp/raytrace-sandbox-source']);
  limactl(['copy', '-r', `${SOURCE}/.`, `${VM}:/tmp/raytrace-sandbox-source/`]);
  // Only worker/sandbox is copied, not package.json: the core learns its version from this
  // (core.version()), which names the image it builds and what `projects.py version` reports.
  inVm(['sh', '-c', 'cat > /tmp/raytrace-sandbox-source/VERSION'], { input: `${packageVersion()}\n` });
  await runLimaWithProgress(['shell', '--workdir', '/', VM, 'sudo', 'python3', '/tmp/raytrace-sandbox-source/setup.py'], { stepLabel: 'VM image setup' });
  inVm(['sh', '-c', `echo ${version} > ${SETUP_MARK}`]);
}

/** Transcripts reach the dashboard through the proxy's sandbox bridge. */
async function ensureBridge() {
  try { await startProxy(); } catch (error) {
    say(`Note: the RayTrace proxy did not start (${error.message.split('\n')[0]}). `
      + 'Commands are still recorded in the VM; Claude Code transcripts reach the dashboard once `raytrace start` works.');
    return;
  }
  // A proxy from before local sandboxes is reused as it is, and has no bridge.
  const bridgePort = bridgePortOf(readConfig(), process.env, { allowZero: true });
  if (bridgePort > 0 && !(await portInUse(bridgePort))) {
    say('Note: the running RayTrace proxy has no sandbox bridge (it predates local sandboxes). '
      + 'Restart it so Claude Code sessions reach the dashboard: raytrace stop && raytrace start');
  }
}

/**
 * Before anything is packed or started: what this machine lacks for a local
 * sandbox, each with its fix, and Lima downloaded if the user agrees.
 */
export async function preflight(flags, { confirm, interactive }) {
  let vmRunning = false;
  try { vmRunning = Boolean(findLima()?.binary) && vmStatus() === 'Running'; } catch { /* reported below */ }
  const rows = await checks({ vmRunning });
  for (const { ok, label, detail } of rows) if (ok === null && label !== 'lima') say(`Note (${label}): ${detail}`);
  const failed = rows.filter((row) => row.ok === false);
  if (failed.length) {
    throw new Error(`This machine is not ready for local sandboxes:\n${failed.map((row) => `  ${row.label}: ${row.detail}${row.fix ? `\n    fix: ${row.fix}` : ''}`).join('\n')}`);
  }
  if (findLima()?.binary) return;
  if (!canDownload()) throw new Error('Local sandboxes need Lima: https://lima-vm.io/docs/installation/');
  const question = `Local sandboxes run in a Linux VM made with Lima (open source, Apache-2.0), which is not installed. `
    + `Download Lima ${LIMA_VERSION} (about 25-40 MB) into ${join(paths.home, 'lima')}? No admin rights needed.`;
  if (!flags.yes) {
    if (!interactive()) throw new Error(`${question}\nRun again with --yes to download it, or install Lima yourself: https://lima-vm.io/docs/installation/`);
    if (!(await confirm(question, true))) throw new Error('Not downloaded. Install Lima yourself to use local sandboxes: https://lima-vm.io/docs/installation/');
  }
  lima = (await downloadLima(say)).binary;
}

export const missingLocalSandboxMessage = (ref) => `No local sandbox named "${ref}". List them with: raytrace sandbox list --local`;
export const ambiguousLocalSandboxMessage = () => 'More than one local sandbox. Name one with: raytrace sandbox list --local';

/**
 * Applies the project's `.raytrace/files.yaml` to a sandbox: the hook refuses
 * the denied paths (reads included), the host locks the project files among
 * them, and the next start keeps the lock. A policy that cannot be read is
 * reported, never silently ignored.
 */
async function applyFilePolicy(id, root, files) {
  if (!root) return null;
  let prepared;
  try {
    prepared = filePolicyForProject({ projectRoot: root, files, homeDir: SANDBOX_HOME });
  } catch (error) {
    say(`File policy not applied: ${error.message}`);
    return null;
  }
  const readJson = (text) => {
    try { return JSON.parse(String(text ?? '').trim().split('\n').at(-1) || '{}'); } catch { return {}; }
  };
  const current = readJson(projects(['guardrails', id]).stdout);
  // `restricted` is the owner's list. Policy locks travel as `lockFiles`, so
  // removing a directory deny rule unlocks what it expanded to without ever
  // leaving those files on the owner's list.
  const restrictedNow = (current.restricted ?? []).filter((path) => typeof path === 'string');
  const applied = projects(['set-guardrails', id], {
    input: JSON.stringify({ ...prepared.guardrails, restricted: restrictedNow }),
  });
  const result = readJson(applied.stdout);
  if (prepared.plan.denied.length || prepared.plan.deniedOperations.length) {
    const locked = result.read_only?.length ?? 0;
    say(`File policy: ${prepared.plan.denied.length + prepared.plan.deniedOperations.length} path(s) refused`
      + `${locked ? `, ${locked} locked read-only` : ''}${prepared.plan.outsideDenied ? ', outside the project denied' : ''}.`);
  }
  return prepared;
}

/** A local sandbox's id, from its id or name; with neither, the only one there is. */
function pickId(ref) {
  const boxes = registry();
  if (ref) {
    const id = resolveLocalSandboxId(ref, boxes);
    if (!id) throw new Error(missingLocalSandboxMessage(ref));
    return id;
  }
  const ids = Object.keys(boxes);
  if (ids.length === 1) return ids[0];
  throw new Error(ids.length ? ambiguousLocalSandboxMessage()
    : 'No local sandboxes yet: raytrace sandbox create --local');
}

/** The size a local sandbox was made with, as far as this machine's records say. */
export function sizeOf(ref) {
  const boxes = registry();
  return boxes[resolveLocalSandboxId(ref, boxes)]?.size ?? DEFAULT_LOCAL_SIZE;
}

/** The new sandbox's name: --name, or the repository folder's; unique among local sandboxes. */
export function sandboxName(flags, root) {
  const name = flags.name ?? basename(root).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 64);
  if (!NAME.test(name)) throw new Error(`"${name}" cannot be a sandbox name: use letters, digits, dot, dash and underscore (up to 64), starting with a letter or digit.`);
  if (byName(registry(), name)) throw new Error(`There is already a local sandbox named ${name}. Pick another with --name, or destroy that one: raytrace sandbox destroy ${name}`);
  return name;
}

/** Best-effort cleanup when a newly created container fails initialization. */
function rollbackNewSandbox(id) {
  try {
    projects(['stop', id], { check: false });
    projects(['delete', id, '--confirm', id, '--forget-evidence']);
    const boxes = registry();
    if (id in boxes) {
      delete boxes[id];
      save(boxes);
    }
    return true;
  } catch {
    // Keep the registry entry when VM cleanup fails so `destroy` can still find it.
    return false;
  }
}

export async function create(name, { root, files, allFiles = files, skipped, total, archive, connect = null, agent = null, size = null, ...asking }) {
  await ensureVm({ size, ...asking });
  const id = `rtp-${randomBytes(16).toString('hex')}`;
  const token = randomBytes(32).toString('base64url');
  const repo = connect?.repo ?? (root ? localRepo(root).repo : null);
  say(`Copying ${files.length} files (${(total / 1048576).toFixed(1)} MiB) from ${root} into a new sandbox`);
  if (skipped.length) say(`Left out (${skipped.length}): ${skipped.slice(0, 8).join(', ')}${skipped.length > 8 ? ', ...' : ''}`);
  try {
    // In here too: one that failed part-way would stay in the VM, in no list, and keep its space.
    projects(['create', id, '--archive', '-', '--needs', String(total), ...sizeFlags(size)], { input: archive });
    // Recorded before post-create steps so destroy can find it if cleanup fails.
    save({ ...registry(), [id]: { name, root, token, created: new Date().toISOString(), size: size ?? DEFAULT_LOCAL_SIZE, ...(repo ? { repo } : {}), ...(agent ? { agent } : {}) } });
    // Before the sandbox starts: that is when the host can make denied project
    // files immutable. `allFiles` includes files the pack left out, so a
    // glob-denied file still reaches the hook and the lock.
    await applyFilePolicy(id, root, allFiles);
    projects(['start', id]);
    projects(['enable-claude', id], { input: readFileSync(HOOK) });
    projects(['set-token', id], { input: token });
  } catch (err) {
    rollbackNewSandbox(id);
    throw err;
  }
  await ensureBridge();
  if (connect?.repo) {
    let res;
    try {
      const out = projects(['exec', id], { input: JSON.stringify({ argv: ['/bin/sh', '-c', connectScript({ repo: connect.repo, sandboxId: id, ref: connect.ref, commit: connect.commit })], mode: 'capture' }) }).stdout;
      res = JSON.parse(out.trim().split('\n').at(-1) || '{}');
    } catch (err) { res = { exit_code: null, output: err.message }; }
    if (res.exit_code !== 0) {
      // A failed clone leaves /workspace a Git repository with no commits, which a
      // second connect would leave as it is: the new sandbox is removed instead,
      // so the same command can simply be run again.
      const reason = String(res.output || 'the clone failed').trim();
      throw new Error(`Could not connect ${name} to GitHub (${connect.repo}): ${reason}\n`
        + (rollbackNewSandbox(id)
          ? 'The new sandbox was removed; your project folder is unchanged. Run the same command again once that is fixed.'
          : `The new sandbox ${name} (${id}) could not be removed. Remove it: raytrace sandbox destroy ${name}`));
    }
  }
  say(`\nLocal sandbox ${name} (${id}) is running.${repo ? ` GitHub relay: ${repo}` : ''}`);
  say(`Size: ${describeSize(size ?? DEFAULT_LOCAL_SIZE)}.`);
  warnIfCrowded();
  warnIfDiskLow();
  say(`${agent ? AGENTS[agent].name : 'Agent'} sessions in it go to your local dashboard; commands, files and connections are recorded in the VM.`);
  say(`Open it:  raytrace connect ${name}${agent ? ` --${agent}` : ''}`);
}

/** Derives a unique local sandbox name when branching without an explicit `--name`. */
export function defaultBranchName(parentName, boxes = registry()) {
  const base = `${String(parentName || 'sandbox').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 52)}-branch`;
  if (!byName(boxes, base)) return base;
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${base.slice(0, 58)}-${n}`;
    if (!byName(boxes, candidate)) return candidate;
  }
  return `${base.slice(0, 50)}-${randomBytes(4).toString('hex')}`;
}

/** Creates a local child sandbox branched from an existing local parent sandbox. */
export async function branch(parentRef, {
  name: requestedName = null,
  inheritWorkspace = true,
  inheritEnv = true,
  inheritAuth = false,
  parentTurnId = null,
  size = null,
  ...asking
} = {}) {
  const parentId = pickId(parentRef);
  const boxes = registry();
  const parent = boxes[parentId];
  const childName = requestedName ? sandboxName({ name: requestedName }, parent.root || parent.name) : defaultBranchName(parent.name, boxes);
  await ensureVm({ size, ...asking });
  const childId = `rtp-${randomBytes(16).toString('hex')}`;
  const token = randomBytes(32).toString('base64url');
  say(`Branching local sandbox ${childName} from ${parent.name} (${parentId})...`);
  let info;
  try {
    const resRaw = projects(['branch', childId, ...sizeFlags(size)], {
      input: JSON.stringify({
        parent: parentId,
        workspace_mode: inheritWorkspace ? 'live' : 'empty',
        inherit_env: Boolean(inheritEnv),
        auth_mode: inheritAuth ? 'owner_session' : 'fresh',
        copy_sandbox_token: false,
        start: false,
      }),
    }).stdout;
    info = JSON.parse(resRaw.trim().split('\n').at(-1) || '{}');
  } catch (err) {
    // A copy that failed part-way would stay in the VM, in no list, and keep its space.
    rollbackNewSandbox(childId);
    throw err;
  }
  const now = new Date().toISOString();
  try {
    save({
      ...registry(),
      [childId]: {
        name: childName,
        root: inheritWorkspace ? (parent.root ?? null) : null,
        token,
        created: now,
        parent_sandbox_id: parentId,
        parent_sandbox_name: parent.name,
        parent_turn_id: parentTurnId || null,
        branched_at: now,
        has_env: Boolean(info.has_env),
        // The core gives a child its parent's size when none is asked for.
        ...(size ?? parent.size ? { size: size ?? parent.size } : {}),
      },
    });
    projects(['start', childId]);
    projects(['enable-claude', childId], { input: readFileSync(HOOK) });
    projects(['set-token', childId], { input: token });
  } catch (err) {
    rollbackNewSandbox(childId);
    throw err;
  }
  await ensureBridge();
  const details = [inheritWorkspace ? 'workspace cloned' : 'empty workspace'];
  if (info.has_env) details.push('/opt/env cloned');
  details.push(inheritAuth ? 'Claude/Codex login copied (allowlisted files only)' : 'fresh /home/node');
  say(`\nLocal child sandbox ${childName} (${childId}) branched from ${parent.name} (${parentId}).`);
  say(`  ${details.join(' · ')}`);
  if (parentTurnId) say(`  parent turn: ${parentTurnId}`);
  say(`  Connect: raytrace connect ${childName}`);
  warnIfCrowded();
  warnIfDiskLow();
  return {
    id: childId,
    name: childName,
    parent_sandbox_id: parentId,
    parent_sandbox_name: parent.name,
    parent_turn_id: parentTurnId || null,
    has_env: Boolean(info.has_env),
  };
}

/** This machine's local sandboxes with their state: running, stopped, or
 * missing (in the registry, gone from the VM). `vmRunning` says whether the
 * states were read from the VM; when it is not running, all are stopped. */
export function localSandboxes() {
  const boxes = registry();
  if (!Object.keys(boxes).length) return { vmRunning: false, sandboxes: [] };
  let running = false;
  try { running = vmStatus() === 'Running'; } catch { /* no Lima: nothing can be running */ }
  const seen = running ? Object.fromEntries(JSON.parse(projects(['list']).stdout || '[]').map((box) => [box.id, box])) : {};
  const sandboxes = Object.entries(boxes).map(([id, { token, ...box }]) => ({
    id, ...box, status: running ? (seen[id]?.status === 'running' ? 'running' : seen[id] ? 'stopped' : 'missing') : 'stopped',
    // Sandboxes made before sizes were kept have theirs on the container only.
    ...(seen[id]?.cpus && seen[id]?.memory_bytes ? { size: { cpus: seen[id].cpus, memoryMib: Math.round(seen[id].memory_bytes / 1048576) } } : {}),
    ...(seen[id]?.out_of_memory ? { out_of_memory: true } : {}),
  }));
  return { vmRunning: running, sandboxes };
}

export async function list() {
  const { vmRunning: running, sandboxes } = localSandboxes();
  if (!sandboxes.length) { say('No local sandboxes. Create one from a Git repository: raytrace sandbox create --local'); return; }
  for (const box of sandboxes) {
    const parentTag = box.parent_sandbox_id ? `  from:${box.parent_sandbox_name || box.parent_sandbox_id.slice(0, 12)}` : '';
    const size = box.size ? `  ${describeSize(box.size)}` : '';
    const ended = box.out_of_memory ? '  ran out of memory' : '';
    say(`${box.name.padEnd(20)}  ${box.status.padEnd(8)}  ${box.id}${size}${ended}${parentTag}  (${formatAge(Date.now() - Date.parse(box.created))} old, local)`);
  }
  if (!running) say(`\nThe RayTrace VM is stopped; \`raytrace sandbox start <name>\` starts it.`);
}

/** Starts a sandbox and gives it this version's hook: the VM keeps the copy
 * the sandbox was created with, which a newer RayTrace has since changed. */
function startWithHook(id) {
  projects(['start', id]);
  projects(['enable-claude', id], { input: readFileSync(HOOK) });
}

/** The project's tracked files, for re-applying its policy on start. */
function projectFileList(root) {
  if (!root) return [];
  const listed = spawnSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { maxBuffer: 256 * 1024 * 1024 });
  if (listed.status !== 0) return [];
  return [...new Set(listed.stdout.toString().split('\0').filter(Boolean))].sort();
}

export async function start(id) {
  id = pickId(id);
  await ensureVm();
  const box = registry()[id];
  // While it is still stopped: this is when a denied project file can be
  // made immutable. The core also applies the stored locks before it starts.
  await applyFilePolicy(id, box.root, projectFileList(box.root));
  startWithHook(id);
  await ensureBridge();
  say(`${box.name} running`);
  warnIfCrowded();
  warnIfDiskLow();
}

/**
 * A path as the lists keep it, and as the VM will: from the project's root,
 * `/`-separated, with no `.` segments, repeated or trailing slashes. Paths the
 * VM would refuse (absolute, a `..` segment, NUL) are refused here, naming the flag.
 */
function listPath(path, flag) {
  const given = String(path).trim().replace(/\\/g, '/');
  const shown = `--${flag} ${String(path).trim().replace(/\0/g, '\\0')}`;
  if (given.includes('\0')) throw new Error(`${shown}: a path cannot contain a NUL character.`);
  if (given.startsWith('/') || given.split('/').includes('..')) {
    throw new Error(`${shown}: paths are from the project's root and cannot leave it.`);
  }
  const clean = posix.normalize(given).replace(/\/+$/, '');
  return clean === '.' ? '' : clean;
}

/**
 * The two lists after a change. A file is on one list at most: restricting a
 * reported file moves it, and the other way round. `clear` takes it off both.
 */
export function changedLists(current, { restrict = [], report = [], clear = [] } = {}) {
  const [toRestrict, toReport, toClear] = [['restrict', restrict], ['report', report], ['clear', clear]]
    .map(([flag, paths]) => paths.map((path) => listPath(path, flag)).filter(Boolean));
  const both = toRestrict.filter((path) => toReport.includes(path));
  if (both.length) throw new Error(`${both[0]} is given to both --restrict and --report; pick one.`);
  const gone = new Set([...toClear, ...toRestrict, ...toReport]);
  const keep = (list) => (list ?? []).filter((path) => !gone.has(path));
  const unique = (list) => [...new Set(list)].sort();
  return { restricted: unique([...keep(current.restricted), ...toRestrict]), watched: unique([...keep(current.watched), ...toReport]) };
}

/**
 * Shows or changes a local sandbox's two file lists.
 * Restrict: the agent's file tools are refused at once, and the file is locked
 * read-only for every program from the sandbox's next start.
 * Report: every read and change of the file is recorded as its own line.
 */
export async function files(ref, change = {}) {
  const id = pickId(ref);
  const changing = ['restrict', 'report', 'clear'].some((key) => change[key]?.length);
  // Refuse a bad path before the VM is started for it.
  if (changing) changedLists({}, change);
  await ensureVm();
  const { name } = registry()[id];
  const read = (args, options) => JSON.parse(projects(args, options).stdout);
  let lists = read(['guardrails', id]);
  if (changing) {
    const wanted = changedLists(lists, change);
    lists = read(['set-guardrails', id], { input: JSON.stringify(wanted) });
  }
  const show = (title, list, none) => say(`${title}\n${list.length ? list.map((path) => `  ${path}${lists.missing.includes(path) ? '   (no such file in the sandbox yet)' : ''}`).join('\n') : `  ${none}`}`);
  say(`${name}${changing ? ': lists updated' : ''}\n`);
  show('Restrict (the agent cannot change these):', lists.restricted, 'none');
  show('\nReport (every read and change is recorded):', lists.watched, 'none');
  const unlocked = lists.restricted.filter((path) => !lists.read_only.includes(path) && !lists.missing.includes(path));
  if (unlocked.length) {
    say(`\nNot locked yet: ${unlocked.join(', ')}\nThe agent's file tools are refused now. To lock ${unlocked.length === 1 ? 'it' : 'them'} against every program: raytrace sandbox stop ${name} && raytrace sandbox start ${name}`);
  }
  if (!changing) say(`\nChange them: raytrace sandbox files ${name} --restrict <path> | --report <path> | --clear <path>`);
}

export async function stop(id) {
  id = pickId(id);
  if (vmStatus() === 'Running') projects(['stop', id]);
  say(`${registry()[id].name} stopped; its files are kept`);
  await maybeStarPrompt();
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

/** The sandbox's Claude Code session ids, from the bridge's transcript copies. */
function sessionIds(id) {
  const listed = (folder) => { try { return readdirSync(folder).filter((file) => file.endsWith('.jsonl')).map((file) => file.slice(0, -6)); } catch { return []; } };
  const raw = [...listed(transcripts(id)), ...listed(earlierTranscripts(id))];
  return [...new Set([...raw, ...raw.map((sid) => formatSandboxSessionId(id, sid))])];
}

/**
 * What --delete-logs / --keep-logs ask for: true (delete), false (keep), or
 * null (neither, so ask). Both together is a contradiction, not a choice.
 */
export function logsChoice(flags) {
  if (flags['delete-logs'] && flags['keep-logs']) throw new Error('Pick one: --delete-logs or --keep-logs.');
  return flags['delete-logs'] ? true : flags['keep-logs'] ? false : null;
}

/**
 * Deletes a local sandbox, and asks about the logs captured in it: deleted
 * with it, or moved to ~/.raytrace/archive/<name>-<time>/ (the Claude Code
 * transcripts and the VM's command, file and network evidence), staying in
 * the dashboard. --delete-logs / --keep-logs answer without asking; without a
 * terminal and neither flag, the logs are kept.
 */
export async function destroy(ref, flags, { ask, interactive }) {
  let deleteLogs = logsChoice(flags);
  const id = pickId(ref);
  const box = registry()[id];
  if (!flags.yes) {
    if (!interactive()) throw new Error('Pass --yes to destroy without a prompt.');
    say(`This deletes local sandbox ${box.name}: its files, and any sign-in made inside it.`);
    if ((await ask('Type the sandbox name to confirm: ')) !== box.name) { say('Not destroyed.'); return; }
  }
  // A destroyed sandbox can no longer be uploaded, so this is the last chance:
  // asked once, default no, and a failed upload leaves the sandbox in place.
  if (!flags.yes && interactive()
    && /^y(es)?$/i.test((await ask('Upload its evidences to RayTrace cloud first? (yes/no) [no]: ')).trim())) {
    const { uploadLogs } = await import('./upload.mjs');
    await uploadLogs({ sandbox: id, yes: true });
  }
  if (deleteLogs === null) {
    deleteLogs = interactive()
      && /^y(es)?$/i.test((await ask('Also delete the logs captured in this sandbox? (yes/no) [no]: ')).trim());
  }

  await ensureVm();
  const inVmNow = JSON.parse(projects(['list']).stdout || '[]');
  const exists = inVmNow.some((item) => item.id === id);
  // Its Playground forks, which are sandboxes of their own in the VM.
  const forks = inVmNow.filter((item) => item.fork_of === id).map((item) => item.id);
  // Stopped first: stopping is recorded too, and must not land after the logs are dealt with.
  if (exists) projects(['stop', id]);
  if (deleteLogs) {
    // Its sessions are filed under its id; ones recorded before that, under their own.
    const { openEvidenceStore } = await import('../proxy/evidence-store.mjs');
    const store = openEvidenceStore(paths.database);
    try { store.forgetSessions([id, ...sessionIds(id)]); } finally { store.close(); }
    rmSync(transcripts(id), { recursive: true, force: true });
    rmSync(join(paths.home, 'sandboxes', id), { recursive: true, force: true });
  } else {
    const folder = join(ARCHIVE, `${box.name}-${stamp()}`);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const { token, ...about } = box;
    writeFileSync(join(folder, 'sandbox.json'), `${JSON.stringify({ id, ...about, destroyed: new Date().toISOString() }, null, 2)}\n`);
    if (exists) writeFileSync(join(folder, 'runtime-evidence.jsonl'), projects(['evidence', id]).stdout);
    for (const from of [transcripts(id), earlierTranscripts(id)]) {
      if (existsSync(from)) { renameSync(from, join(folder, 'claude-code')); break; }
    }
    // Forks' transcripts are filed under their own ids; their recorded
    // commands are already in the dashboard, with the forks themselves.
    for (const fork of forks) {
      if (!existsSync(transcripts(fork))) continue;
      mkdirSync(join(folder, 'forks'), { recursive: true, mode: 0o700 });
      renameSync(transcripts(fork), join(folder, 'forks', fork));
    }
    rmSync(join(paths.home, 'sandboxes', id), { recursive: true, force: true });
    say(`Logs moved to ${folder}`);
    say('Its Claude Code sessions stay in your dashboard.');
  }
  // The VM's record of it goes either way: deleted, or by now in the archive.
  for (const fork of forks) {
    projects(['stop', fork], { check: false });
    projects(['delete', fork, '--confirm', fork, '--forget-evidence']);
  }
  if (deleteLogs) for (const fork of forks) rmSync(transcripts(fork), { recursive: true, force: true });
  if (exists) projects(['delete', id, '--confirm', id, '--forget-evidence']);
  const boxes = registry();
  delete boxes[id];
  save(boxes);
  say(`${box.name} destroyed${forks.length ? `, with its ${forks.length} Playground fork${forks.length === 1 ? '' : 's'}` : ''}${deleteLogs ? ', and its logs' : ''}.`);
  // The proxy keeps the Playground's forks in memory: one this CLI started is
  // restarted, so the forks just deleted are not listed any more.
  if (deleteLogs && forks.length && runningPid()) { await stopProxy(); await startProxy(); }
}

/** A terminal in the sandbox, through the VM; with `claude`, Claude Code
 * starts in it first. Leaving it keeps the sandbox running. */
/** The local dashboard's Prompts, only those that ran in this sandbox. */
export const promptsLink = (id) => `http://127.0.0.1:${portOf(readConfig())}/?box=${encodeURIComponent(id)}`;

export async function shell(id, { agent } = {}) {
  id = pickId(id);
  await ensureVm();
  startWithHook(id);
  await ensureBridge();
  const { name } = registry()[id];
  warnIfDiskLow();
  say(agent ? `Connected to ${name}, starting ${AGENTS[agent].name} without approval prompts (the sandbox is what contains it); when it exits you are in the sandbox's shell. The sandbox keeps running.`
    : `Connected to ${name}. Run an agent here (${Object.keys(AGENTS).join(', ')}); exit and relaunch with raytrace connect ${name} --<agent> to start one directly, with RayTrace routing and no approval prompts. The sandbox keeps running.`);
  say(`Its prompts, and only its: ${promptsLink(id)}`);
  say('Recorded commands, files and connections: raytrace open, then Sandbox evidence\n');
  projects(['shell', id, ...(agent ? ['--agent', agent] : [])], { inherit: true, check: false });
  say(`\nLeft ${name}. It is still running. Back in: raytrace connect ${name}   Stop it: raytrace sandbox stop ${name}`);
  await maybeStarPrompt();
}
