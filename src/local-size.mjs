// How big a local sandbox is, and how big the VM they share must be for it.
//
// Each sandbox has its own limits (worker/sandbox/core/mechanics.py Limits), all
// inside one Lima VM (worker/sandbox/lima.yaml). Docker refuses more cores than
// the VM has but accepts any amount of memory, so what does not fit is found here.
import { availableParallelism, totalmem } from 'node:os';

const MIB = 1024 * 1024;

/** The cloud's sizes, by the same names. */
export const LOCAL_SIZES = {
  small: { cpus: 1, memoryMib: 2048 },
  medium: { cpus: 2, memoryMib: 4096 },
  large: { cpus: 4, memoryMib: 8192 },
};
/** What a local sandbox gets when no size is named: core DEFAULT_LIMITS. */
export const DEFAULT_LOCAL_SIZE = { cpus: 2, memoryMib: 2048 };
/** The VM as lima.yaml makes it. */
export const DEFAULT_VM = { cpus: 4, memoryMib: 4096 };
// What the VM needs besides the sandbox: Ubuntu, Docker, the collector and viewer.
const VM_OVERHEAD_MIB = 1024;
// What stays with the host when the VM is made larger than its default.
const HOST_RESERVE_MIB = 4096;
// Below this a coding agent does not run.
const MIN_MEMORY_MIB = 512;

const usage = (message) => Object.assign(new Error(message), { exitCode: 2 });
const gb = (mib) => `${Number((mib / 1024).toFixed(1))} GB`;
/** `2 cores, 4 GB` */
export const describeSize = ({ cpus, memoryMib }) => `${cpus} core${cpus === 1 ? '' : 's'}, ${gb(memoryMib)}`;

export const thisMachine = () => ({ cpus: availableParallelism(), memoryMib: Math.floor(totalmem() / MIB) });

/** The largest sandbox this machine can run: the default VM always counts,
 * since that is what every local sandbox has run in. */
export function largestSize(machine = thisMachine()) {
  return {
    cpus: Math.max(1, machine.cpus),
    memoryMib: Math.max(DEFAULT_VM.memoryMib, machine.memoryMib - HOST_RESERVE_MIB) - VM_OVERHEAD_MIB,
  };
}

function parseCpus(raw) {
  const text = String(raw).trim();
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(text) || Number(text) < 0.5) {
    throw usage(`Invalid --cpus "${raw}": use a number of cores, at least 0.5, such as 2 or 1.5.`);
  }
  return Number(text);
}

function parseMemory(raw) {
  const match = /^(\d{1,6}(?:\.\d{1,2})?)\s*(g|gb|gib|m|mb|mib)?$/i.exec(String(raw).trim());
  if (!match) throw usage(`Invalid --memory "${raw}": use an amount such as 4g or 1536m.`);
  const mib = Math.round(Number(match[1]) * (/^m/i.test(match[2] ?? 'g') ? 1 : 1024));
  if (mib < MIN_MEMORY_MIB) throw usage(`--memory ${raw} is too little for a coding agent: use at least ${MIN_MEMORY_MIB}m.`);
  return mib;
}

/**
 * The size asked for with --size, or --cpus and --memory: {cpus, memoryMib}, or
 * null when none was. One of --cpus and --memory alone keeps the other at
 * `base`. Refuses what this machine could never run.
 */
export function localSize({ size, cpus, memory } = {}, { base = DEFAULT_LOCAL_SIZE, machine = thisMachine() } = {}) {
  if (size == null && cpus == null && memory == null) return null;
  if (size != null && (cpus != null || memory != null)) throw usage('Pick one: --size, or --cpus and --memory.');
  let wanted;
  if (size != null) {
    const name = String(size).trim().toLowerCase();
    if (!Object.hasOwn(LOCAL_SIZES, name)) throw usage(`Invalid sandbox size "${size}". Choose one of: ${Object.keys(LOCAL_SIZES).join(', ')}.`);
    wanted = LOCAL_SIZES[name];
  } else {
    wanted = { cpus: cpus == null ? base.cpus : parseCpus(cpus), memoryMib: memory == null ? base.memoryMib : parseMemory(memory) };
  }
  const most = largestSize(machine);
  if (wanted.cpus > most.cpus || wanted.memoryMib > most.memoryMib) {
    throw usage(`A local sandbox with ${describeSize(wanted)} does not fit on this machine: the most is ${describeSize(most)} `
      + '(the rest is kept for your other programs). No sandbox was created.');
  }
  return { ...wanted };
}

/** The VM a sandbox of `size` needs, or null when `vm` is already big enough. Never smaller than `vm`. */
export function vmFor(size, vm = DEFAULT_VM) {
  const cpus = Math.max(vm.cpus, Math.ceil(size.cpus));
  const memoryMib = Math.max(vm.memoryMib, size.memoryMib + VM_OVERHEAD_MIB);
  return cpus === vm.cpus && memoryMib === vm.memoryMib ? null : { cpus, memoryMib };
}

/** What a VM of that size leaves this machine, in words, and whether that is
 * `little`. From total memory: what is free right now changes by the minute, and
 * the VM takes its memory as it needs it, not when it starts. */
export function hostLeft(vm, machine = thisMachine()) {
  const left = Math.max(0, machine.memoryMib - vm.memoryMib);
  // Linux reports a little less memory than the machine was sold with.
  const little = left < HOST_RESERVE_MIB * 0.9;
  return { little, text: `The VM may use up to ${gb(vm.memoryMib)} of this machine's ${gb(machine.memoryMib)}, leaving ${gb(left)} for your other programs.`
    + (little ? ' That is little: they may slow down or be ended.' : '') };
}

/** A warning when what is running may together use more memory than the VM has
 * for it, or null. `running` is each one's limit in bytes. */
export function crowding(running, vm) {
  const together = running.reduce((sum, bytes) => sum + (bytes || 0), 0) / MIB;
  const room = vm.memoryMib - VM_OVERHEAD_MIB;
  if (running.length < 2 || together <= room) return null;
  return `The ${running.length} running sandboxes may use up to ${gb(together)} together, and the VM has about ${gb(room)} for them. `
    + 'If it runs out, any of them can be ended. Stop one you do not need: raytrace sandbox stop <name>';
}

// Below this the disk the VM's sandboxes share is worth a word. A new sandbox is
// refused at 1 GB, and commands fail at 0 (worker/sandbox/local_disk.py).
const LOW_DISK = 3 * 1024 * MIB;

/** What to say about the shared disk with `available` bytes left, or null. */
export function lowDisk(available) {
  if (!(available < LOW_DISK)) return null;
  const left = available < 64 * MIB ? 'The disk all local sandboxes share is full: commands that write files will fail.'
    : `The disk all local sandboxes share has ${available < 1024 * MIB ? `${Math.floor(available / MIB)} MB` : gb(Math.floor(available / MIB))} left.`;
  return `${left} Delete files you do not need inside a sandbox, or remove one: raytrace sandbox destroy <name>`;
}

/** limactl's flags for a VM of that size; its --memory is in GiB. */
export const vmFlags = ({ cpus, memoryMib }) => ['--cpus', String(cpus), '--memory', String(memoryMib / 1024)];

/** projects.py's flags for a sandbox of that size. */
export const sizeFlags = (size) => (size ? ['--cpus', String(size.cpus), '--memory', `${size.memoryMib}m`] : []);
