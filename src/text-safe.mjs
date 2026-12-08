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
