export const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;
export function normalizeUsername(raw) {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

export function usernameProblem(username) {
  return USERNAME_RE.test(username)
    ? null
    : 'username must be 3-32 characters: lowercase letters, digits, dot, dash or underscore, starting with a letter or digit';
}

const E164_RE = /^\+[1-9]\d{7,14}$/;
export function asciiDigits(s) {
  return s.replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0)).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
}

/** E.164, or null. Iranian local mobiles (09xx...) and 00-prefixed numbers are accepted and rewritten. */
export function normalizePhone(raw) {
  let s = asciiDigits(String(raw)).replace(/[\s\-().]/g, '');
  if (s.startsWith('00')) s = `+${s.slice(2)}`;
  if (/^09\d{9}$/.test(s)) s = `+98${s.slice(1)}`;
  return E164_RE.test(s) ? s : null;
}

