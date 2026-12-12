/** Slices up to `max` UTF-16 code units without splitting a surrogate pair. */
export function safeSlice(text, max) {
  const str = String(text ?? '');
  if (max <= 0) return '';
  if (str.length <= max) return str;
  const code = str.charCodeAt(max - 1);
  return code >= 0xd800 && code <= 0xdbff ? str.slice(0, max - 1) : str.slice(0, max);
}

// Control characters a terminal acts on: C0 except tab and newline, a carriage
// return that does not end a CRLF line, DEL and C1. Recorded text (a prompt, a
// file the agent read, the model's reply) can carry `ESC ]52;` (writes the
// clipboard), `ESC ]0;` (window title), `ESC [2J` (clears the screen) or
// `ESC ]8;;URL` (a link whose text is not its target).
const TERMINAL_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|\r(?!\n)/g;

/** Shows control characters as text (`ESC` becomes `\x1b`), so recorded text
 * printed to a terminal is read, never run. Tabs and line breaks are kept. */
export function visibleControls(text) {
  return String(text ?? '').replace(TERMINAL_CONTROLS, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

/** Normalizes whitespace to a single line and truncates safely on a whole code
 * point. Control characters are shown as text, as in visibleControls(). */
export function safeOneLine(text, max = 96) {
  const flat = visibleControls(String(text ?? '').replace(/\s+/g, ' ').trim());
  return flat.length > max ? `${safeSlice(flat, max - 1)}…` : flat;
}

/** A sandbox's age, for a list a person reads: `42 s`, `7 min`, `3 h`, `2 d`.
 * Floors, so a sandbox created 40 seconds ago is not reported as a minute old,
 * and never prints `0 min`. */
export function formatAge(ms, maxAgeMs = 0) {
  const age = Math.floor(Math.max(0, Number(ms) || 0) / 1000);
  if (age < 60) return `${age} s`;
  if (age < 3600) return `${Math.floor(age / 60)} min`;
  if (age < 86_400) return `${Math.floor(age / 3600)} h`;
  return `${Math.floor(age / 86_400)} d`;
}
