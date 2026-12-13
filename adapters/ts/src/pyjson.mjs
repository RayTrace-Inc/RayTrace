/**
 * Python-compatible text helpers. The TypeScript adapter has to produce the
 * same bytes as the Python one in two places: the bundle seal
 * (`json.dumps(..., sort_keys=True, separators=(",", ":"))`) and the shell
 * commands sent to the VM (`shlex.quote`, `json.dumps` defaults). Plain
 * `JSON.stringify` differs from Python on key order and non-ASCII text, so a
 * bundle sealed in one language would not verify in the other.
 */

/** Python truthiness: None, False, 0, '', empty list and empty dict are false. */
export function pyTruthy(value) {
  if (value == null || value === false || value === 0 || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return Boolean(value);
}

/** Python's `a or b or c`: the first truthy value, else the last one (None for undefined). */
export function pyOr(...values) {
  for (const value of values) if (pyTruthy(value)) return value;
  const last = values.at(-1);
  return last === undefined ? null : last;
}

/** Python's `str()` for the scalar values the collector stores. */
export function pyStr(value) {
  if (value == null) return 'None';
  if (value === true) return 'True';
  if (value === false) return 'False';
  return String(value);
}

/** Python's `int()` for numbers and numeric strings. */
export function pyInt(value) {
  if (value === true) return 1;
  if (value === false) return 0;
  const number = typeof value === 'string' ? Number(value.trim()) : Number(value);
  if (!Number.isFinite(number)) throw new TypeError(`invalid literal for int(): ${pyStr(value)}`);
  return Math.trunc(number);
}

const sortDeep = (value) => {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === 'object') {
    // Python's sort_keys compares code points; the adapter's keys are ASCII, where
    // that equals JavaScript's UTF-16 order.
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortDeep(value[key])]));
  }
  return value;
};

/** `ensure_ascii=True`: every character above U+007F as a lowercase \uXXXX escape.
 * A character outside the BMP is already two UTF-16 units in a JS string, which is
 * exactly the surrogate pair Python writes. */
const asciiOnly = (text) => text.replace(/[\u0080-\uffff]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);

/**
 * `json.dumps(value, sort_keys=..., indent=..., separators=...)` with Python's
 * default `ensure_ascii=True`. Separators default to Python's: `(', ', ': ')`
 * without indent and `(',', ': ')` with it.
 */
export function pyDumps(value, { sortKeys = false, indent = null, separators = null } = {}) {
  const data = sortKeys ? sortDeep(value) : value;
  const [item, key] = separators ?? (indent == null ? [', ', ': '] : [',', ': ']);
  if (indent == null && item === ',' && key === ':') return asciiOnly(JSON.stringify(data));
  if (indent != null && item === ',' && key === ': ') return asciiOnly(JSON.stringify(data, null, indent));
  return asciiOnly(stringifyWith(data, item, key, indent, ''));
}

function stringifyWith(value, item, key, indent, pad) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  const inner = indent == null ? '' : pad + ' '.repeat(indent);
  const open = indent == null ? '' : `\n${inner}`;
  const close = indent == null ? '' : `\n${pad}`;
  const sep = indent == null ? item : `${item.trimEnd()}\n${inner}`;
  if (Array.isArray(value)) {
    if (!value.length) return '[]';
    return `[${open}${value.map((entry) => stringifyWith(entry, item, key, indent, inner)).join(sep)}${close}]`;
  }
  const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
  if (!entries.length) return '{}';
  return `{${open}${entries.map(([name, entry]) => `${JSON.stringify(name)}${key}${stringifyWith(entry, item, key, indent, inner)}`).join(sep)}${close}}`;
}

/** Python's `shlex.quote`. */
export function shlexQuote(text) {
  const value = String(text);
  if (!value) return "''";
  if (!/[^\w@%+=:,./-]/.test(value)) return value;
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}
