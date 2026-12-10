/** Slices up to `max` UTF-16 code units without splitting a surrogate pair. */
export function safeSlice(text, max) {
  const str = String(text ?? '');
  if (max <= 0) return '';
  if (str.length <= max) return str;
  const code = str.charCodeAt(max - 1);
  return code >= 0xd800 && code <= 0xdbff ? str.slice(0, max - 1) : str.slice(0, max);
}

/** Normalizes whitespace to a single line and truncates safely on a whole code point. */
export function safeOneLine(text, max = 96) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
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
