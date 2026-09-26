// The provider settings model: what may be added, what each venue needs, and
// how a providers row is turned into something safe to serve.
//
// The catalogue below mirrors the switch in marketbot's
// internal/provider/registration/register.go. That switch is what decides
// whether a row becomes a trading venue: a code it does not know is logged as
// "Unknown provider code" and skipped, so a free-form code here would create a
// row that looks configured on this page and does nothing in the bot. Adding a
// venue is a Go package first and a row second - keep the two in step.
//
// The default URLs are the consts inside those packages, not the values
// `marketbot seed` wrote into providers.base_url - three of the six seeded
// values are stale (nobitex's apiv2 host, ramzinex's two hosts, abanprime's
// docs site). A URL stored here is an *override*, kept in providers.config and
// empty unless an operator sets one; with no override the bot uses its own
// const. That is why editing this page cannot break a venue that was working.

import { decryptSecret, encryptSecret, isEncrypted, maskSecret } from './credentials.js';

/** @typedef {{ field: string, label: string, env: string, hint?: string }} CredentialField */

export const PROVIDER_CATALOG = {
  nobitex: {
    name: 'Nobitex',
    credentials: [
      { field: 'api_key', label: 'API key', env: 'NOBITEX_API_KEY' },
      { field: 'api_secret', label: 'Private key', env: 'NOBITEX_API_SECRET', hint: 'Ed25519 private key - requests are signed, not bearer-authenticated' },
    ],
    urls: [{ field: 'base_url', label: 'API host', default: 'https://apiv2.nobitex.ir' }],
  },
  wallex: {
    name: 'Wallex',
    credentials: [{ field: 'api_key', label: 'API key', env: 'WALLEX_API_KEY' }],
    urls: [{ field: 'base_url', label: 'API host', default: 'https://api.wallex.ir/v1' }],
  },
  tabdeal: {
    name: 'Tabdeal',
    credentials: [
      { field: 'api_key', label: 'API key', env: 'TABDEAL_API_KEY' },
      { field: 'api_secret', label: 'API secret', env: 'TABDEAL_API_SECRET', hint: 'HMAC-SHA256 signing secret' },
    ],
    urls: [{ field: 'base_url', label: 'API host', default: 'https://api1.tabdeal.org' }],
  },
  bitpin: {
    name: 'Bitpin',
    credentials: [
      { field: 'api_key', label: 'API key', env: 'BITPIN_API_KEY' },
      { field: 'api_secret', label: 'Secret key', env: 'BITPIN_SECRET_KEY', hint: 'HMAC-SHA256 signing secret' },
    ],
    urls: [{ field: 'base_url', label: 'API host', default: 'https://api.bitpin.ir/api/v1' }],
  },
  ramzinex: {
    name: 'Ramzinex',
    credentials: [
      { field: 'api_key', label: 'API key', env: 'RAMZINEX_API_KEY' },
      { field: 'api_secret', label: 'Secret key', env: 'RAMZINEX_SECRET_KEY', hint: 'Exchanged for a 10-minute bearer token' },
    ],
    // Two hosts, and they are not interchangeable: the public one serves the
    // order book from anywhere, the private one is geo-blocked to Iran and
    // answers 403 to everything else (SOCKS5_PROXY on the bot is the way in).
    urls: [
      { field: 'base_url', label: 'Public host', default: 'https://publicapi.ramzinex.com', hint: 'Order book and currencies - no credentials' },
      { field: 'private_base_url', label: 'Private host', default: 'https://api.ramzinex.ir', hint: 'Authenticated endpoints - geo-blocked to Iran' },
    ],
  },
  abanprime: {
    name: 'Aban Tether Prime',
    credentials: [
      { field: 'api_key', label: 'API key', env: 'ABANPRIME_API_KEY' },
      { field: 'api_secret', label: 'Secret key', env: 'ABANPRIME_SECRET_KEY' },
    ],
    // The one venue whose host is genuinely not published in the code. Without
    // it registration skips the provider entirely, so it is required here.
    urls: [{ field: 'base_url', label: 'API host', default: '', env: 'ABANPRIME_BASE_URL', required: true, hint: 'Aban does not publish a fixed host - the bot skips this venue without one' }],
  },
};

export const KNOWN_CODES = Object.keys(PROVIDER_CATALOG);

/** Every field name the config blob is allowed to carry, for validation. */
export function catalogFields(code) {
  const entry = PROVIDER_CATALOG[code];
  if (!entry) return { credentials: [], urls: [] };
  return { credentials: entry.credentials, urls: entry.urls };
}

const MAX_SECRET_LENGTH = 4096;
const MAX_URL_LENGTH = 255; // providers.base_url is varchar(255); keep overrides to the same ceiling.

/**
 * A URL an exchange client may be pointed at. Only https, only a host - no
 * credentials in the authority, no query or fragment. A base URL is
 * concatenated with a path and then signed, so anything that can smuggle a
 * second component into it is a way to redirect signed orders.
 */
export function validateBaseURL(raw) {
  const value = String(raw ?? '').trim().replace(/\/+$/, '');
  if (value === '') return { value: '', error: null };
  if (value.length > MAX_URL_LENGTH) return { value: null, error: `URL must be at most ${MAX_URL_LENGTH} characters` };

  let url;
  try {
    url = new URL(value);
  } catch {
    return { value: null, error: `"${value}" is not a valid URL` };
  }
  if (url.protocol !== 'https:') return { value: null, error: 'URL must be https - exchange credentials are not sent over plaintext' };
  if (url.username || url.password) return { value: null, error: 'URL must not carry credentials' };
  if (url.search || url.hash) return { value: null, error: 'URL must not have a query string or fragment' };
  return { value, error: null };
}

export function validateSecret(raw) {
  const value = String(raw ?? '');
  if (value.length > MAX_SECRET_LENGTH) return { value: null, error: `credential must be at most ${MAX_SECRET_LENGTH} characters` };
  // A key pasted out of a password manager often arrives with a newline; a
  // signature computed over the trailing byte fails with no useful message.
  const trimmed = value.trim();
  if (trimmed === '') return { value: null, error: 'credential must not be empty - use DELETE to clear it' };
  return { value: trimmed, error: null };
}

// The credit field: what a venue lends beyond the account's own funds, per
// asset. Read by the bot's registration (internal/provider/registration/
// credit.go) and counted on top of the free balance by every pre-trade check -
// the field name and the value shapes are one contract with it.
export const CREDIT_FIELD = 'credit';
export const CREDIT_UNLIMITED = 'unlimited';
const MAX_CREDIT_ASSETS = 20;
const ASSET_RE = /^[A-Z0-9]{2,12}$/;

/**
 * A credit object as the bot will read it: asset code to a non-negative number
 * (in the asset's internal unit - IRT is Toman) or "unlimited". Zero amounts are
 * dropped, since a zero line is no line. An empty result clears the field.
 */
export function validateCredit(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { value: null, error: 'credit must be an object of asset to amount, e.g. {"IRT": 5000000000}' };
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_CREDIT_ASSETS) return { value: null, error: `at most ${MAX_CREDIT_ASSETS} assets` };
  const value = {};
  for (const [rawAsset, rawAmount] of entries) {
    const asset = String(rawAsset).trim().toUpperCase();
    if (!ASSET_RE.test(asset)) return { value: null, error: `"${rawAsset}" is not an asset code` };
    if (typeof rawAmount === 'string' && rawAmount.trim().toLowerCase() === CREDIT_UNLIMITED) {
      value[asset] = CREDIT_UNLIMITED;
      continue;
    }
    const amount = typeof rawAmount === 'number' ? rawAmount : Number(String(rawAmount ?? '').replaceAll(',', '').trim());
    if (rawAmount === '' || rawAmount === null || !Number.isFinite(amount) || amount < 0) {
      return { value: null, error: `${asset}: credit must be a non-negative number or "${CREDIT_UNLIMITED}"` };
    }
    if (amount > 0) value[asset] = amount;
  }
  return { value: Object.keys(value).length ? value : null, error: null };
}

/** The stored credit object as sorted rows for a page, or [] when none. */
function creditRows(stored) {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return [];
  return Object.entries(stored)
    .map(([asset, amount]) => ({ asset, amount: amount === CREDIT_UNLIMITED ? CREDIT_UNLIMITED : Number(amount) }))
    .sort((a, b) => a.asset.localeCompare(b.asset));
}

export function validateName(raw) {
  const value = String(raw ?? '').trim();
  if (value === '') return { value: null, error: 'name must not be empty' };
  if (value.length > 100) return { value: null, error: 'name must be at most 100 characters' };
  return { value, error: null };
}

/**
 * The row as the pages see it: catalogue metadata, which credentials are set
 * (never their values), and which URL each venue will actually use. `config`
 * itself is never served - it holds ciphertext, and serving ciphertext invites
 * someone to try offline what they cannot try online.
 *
 * `botInfo` is this venue's entry in the bot's published config. It is the only
 * honest answer to "does the bot have a key for this venue": the bot falls back
 * to its own environment, and this service runs in a different container and
 * cannot see that environment. With no bot publishing, the environment columns
 * read "unknown" rather than "not set".
 */
export function providerView(row, { botInfo = null } = {}) {
  const code = row.code;
  const entry = PROVIDER_CATALOG[code];
  const config = row.config && typeof row.config === 'object' ? row.config : {};
  const resolved = botInfo?.credentials ?? null;

  const credentials = (entry?.credentials ?? []).map((field) => {
    const stored = config[field.field];
    let mask = null;
    let unreadable = false;
    if (stored) {
      try {
        mask = maskSecret(decryptSecret(stored));
      } catch {
        // The key changed, or the row was written with a different one. Say so
        // rather than reporting the credential as absent - "not set" would send
        // an operator looking for a key that is right there.
        unreadable = true;
      }
    }
    // What the running bot resolved this field to, when it is publishing:
    // "database", "environment" or "none". The bot prefers the row and falls
    // back to its env, so a field stored here can still be reported as
    // environment-sourced until the bot reloads.
    const botSource = resolved ? (resolved[field.field] ?? 'none') : null;
    return {
      field: field.field,
      label: field.label,
      hint: field.hint ?? null,
      env: field.env,
      stored: Boolean(stored),
      unreadable,
      mask: mask?.hint ?? null,
      length: mask?.length ?? null,
      // Where the *bot* is getting it from right now, or null when no bot is
      // publishing and the question cannot be answered.
      active_source: botSource,
    };
  });

  const urls = (entry?.urls ?? []).map((u) => {
    const override = typeof config[u.field] === 'string' ? config[u.field] : '';
    return {
      field: u.field,
      label: u.label,
      hint: u.hint ?? null,
      env: u.env ?? null,
      default: u.default,
      required: Boolean(u.required),
      override: override || null,
      effective: override || u.default || null,
      // The host the running bot is actually calling, when it says.
      active: botInfo?.urls?.[u.field] ?? null,
    };
  });

  return {
    id: row.id,
    code,
    name: row.name,
    known: Boolean(entry),
    catalog_name: entry?.name ?? null,
    is_active: row.is_active,
    // The seeded column. Kept visible because it is what is in the table, and
    // flagged when it disagrees with the host the bot actually uses, so nobody
    // edits it expecting an effect.
    seeded_base_url: row.base_url ?? null,
    credentials,
    urls,
    // Registration needs every required URL before it will build the provider.
    registrable: Boolean(entry) && urls.every((u) => !u.required || u.effective),
    // Whether the bot currently has this venue registered, and how it is faring.
    registered: Boolean(botInfo),
    circuit_state: botInfo?.circuit_state ?? null,
    order_circuit_state: botInfo?.order_circuit_state ?? null,
    // Credit lines as stored here, and as the running bot is counting them -
    // env-configured lines appear only in the second.
    credit: creditRows(config[CREDIT_FIELD]),
    active_credit: botInfo ? creditRows(botInfo.credit) : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * Applies a credential/URL patch to an existing config blob. Secrets are
 * encrypted here so no caller has to remember to; URLs are stored as given.
 * A field set to null is removed, which is how a venue is put back on its
 * default host or its environment credential.
 */
export function applyConfigPatch(existing, patch) {
  const config = { ...(existing && typeof existing === 'object' ? existing : {}) };
  for (const [field, value] of Object.entries(patch)) {
    if (value === null) {
      delete config[field];
    } else if (value.credit) {
      config[field] = value.credit;
    } else if (value.secret) {
      config[field] = encryptSecret(value.secret);
    } else {
      config[field] = value.url;
    }
  }
  return config;
}

export { isEncrypted };
