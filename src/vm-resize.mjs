// Who is changing the size of the RayTrace VM, in a file beside the CLI's other
// records. While one command does, no other may use the VM: it is about to stop.
// The file also holds the settings the VM had, so that when that command is
// killed part-way, the next one can put them back.
import { randomBytes } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const fileIn = (home) => join(home, 'vm-resize.json');
// Longer than a resize can take. Past it a live process with that id is taken
// for another program that was given the same id.
const LONGEST_MS = 60 * 60 * 1000;

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

/** The resize that is under way or was cut short, or null. `active` says which. */
export function resizeState(home) {
  let record;
  try { record = JSON.parse(readFileSync(fileIn(home), 'utf8')); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`Cannot read ${fileIn(home)}, the record of an unfinished change to the RayTrace VM: ${error.message}`, { cause: error });
  }
  return { ...record, active: !record.failed && alive(record.pid) && Date.now() - record.at < LONGEST_MS };
}

function write(home, record) {
  mkdirSync(home, { recursive: true });
  const temporary = `${fileIn(home)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temporary, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
  return temporary;
}

/** Takes the VM for a resize; false when another command has it, or left it unfinished. */
export function beginResize(home) {
  const temporary = write(home, { pid: process.pid, at: Date.now() });
  // A link appears whole and only once, so two commands never both have it.
  try { linkSync(temporary, fileIn(home)); return true; } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  } finally { rmSync(temporary, { force: true }); }
}

/** Notes what putting the VM back would take. Only by the command that has it. */
export function noteResize(home, details) {
  renameSync(write(home, { pid: process.pid, at: Date.now(), ...details }), fileIn(home));
}

export const endResize = (home) => rmSync(fileIn(home), { force: true });

/** Whether the VM's settings are what they were before the resize, as far as it got to change them. */
export function settingsAreBack({ configFile, config } = {}) {
  if (!config) return true;
  try { return readFileSync(configFile, 'utf8') === config; } catch { return false; }
}

/** Ends a resize that failed. While the former settings are not back, the record
 * is all there is to restore them from: it stays, for the next command to use. */
export function failResize(home) {
  try {
    const { active, ...record } = resizeState(home) ?? {};
    if (settingsAreBack(record)) endResize(home);
    else renameSync(write(home, { ...record, failed: true }), fileIn(home));
  } catch { /* the record stays as it is, and is free once this process ends */ }
}
