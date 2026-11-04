// Formatting that keeps responses byte-compatible with what the Go API sent.

/** Go's "2006-01-02 15:04:05" layout, in the server's local time. */
export function goLocalTimestamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

/**
 * Go's "2006-01-02 15:04:05" layout for a timestamp string the bot wrote, in
 * the zone offset written into it - which is what Go printed after parsing it
 * back. Falls back to local time when the string carries no offset.
 */
export function goTimestampInOwnZone(raw) {
  const t = Date.parse(raw);
  if (!Number.isFinite(t)) return null;
  const m = /(Z|([+-])(\d{2}):(\d{2}))$/.exec(String(raw).trim());
  if (!m) return goLocalTimestamp(new Date(t));
  const offsetMin = m[1] === 'Z' ? 0 : (m[2] === '-' ? -1 : 1) * (Number(m[3]) * 60 + Number(m[4]));
  const d = new Date(t + offsetMin * 60_000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

/** RFC3339 in UTC to the second, as Go's time.RFC3339 on a UTC time. */
export function rfc3339(date) {
  return new Date(date).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** A Postgres DATE (YYYY-MM-DD) as Go marshalled the time.Time it scanned into. */
export function dateAsGoTime(day) {
  return `${day}T00:00:00Z`;
}

/**
 * A number the way Go's strconv.FormatFloat(f, 'f', -1, 64) writes it: shortest
 * round-tripping digits, never an exponent.
 */
export function goFloat(n) {
  if (!Number.isFinite(n)) return String(n);
  const s = String(n);
  const e = s.indexOf('e');
  if (e === -1) return s;

  const negative = s.startsWith('-');
  const mantissa = s.slice(negative ? 1 : 0, e);
  const exp = Number.parseInt(s.slice(e + 1), 10);
  const dot = mantissa.indexOf('.');
  const digits = mantissa.replace('.', '');
  // Where the decimal point lands once the exponent is applied.
  const point = (dot === -1 ? mantissa.length : dot) + exp;

  let out;
  if (point <= 0) out = `0.${'0'.repeat(-point)}${digits}`;
  else if (point >= digits.length) out = digits + '0'.repeat(point - digits.length);
  else out = `${digits.slice(0, point)}.${digits.slice(point)}`;
  return (negative ? '-' : '') + out;
}

/** One CSV field, quoted the way Go's encoding/csv decides to. */
export function csvField(value) {
  const s = value === null || value === undefined ? '' : String(value);
  const needsQuotes = s === '' ? false : /[",\r\n]/.test(s) || s[0] === ' ' || s[0] === '\t';
  return needsQuotes ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvRow(fields) {
  return `${fields.map(csvField).join(',')}\n`;
}

export const NO_CACHE = 'no-cache, no-store, must-revalidate';

export function parseIntParam(value, { min = 1, max = Number.MAX_SAFE_INTEGER, fallback }) {
  if (value === undefined || value === '') return fallback;
  if (!/^-?\d+$/.test(String(value))) return fallback;
  const n = Number.parseInt(value, 10);
  return n >= min && n <= max ? n : fallback;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUUID(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** Go's strconv.ParseBool. */
export function parseGoBool(value) {
  if (['1', 't', 'T', 'TRUE', 'true', 'True'].includes(value)) return true;
  if (['0', 'f', 'F', 'FALSE', 'false', 'False'].includes(value)) return false;
  return null;
}
