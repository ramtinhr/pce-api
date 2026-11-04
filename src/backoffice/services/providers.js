// The provider settings model: what may be added, what each venue needs, and
// how a providers row is turned into something safe to serve.
//
// Which venues exist, and which credentials and hosts each reads, is the bot's
// to say: it publishes its catalogue (marketbot/internal/provider/registration/
// catalog.go) in its config, and every route here works from that. A code the
// bot cannot build would be a row that looks configured on this page and is
// skipped at registration, so nothing outside the catalogue can be added.
//
// BUILTIN_CATALOG is the same list, used only while no bot is publishing - so
// the page still works with the bot stopped. It can fall behind the bot without
// harm: the moment a bot publishes, its own list replaces this one.
//
// A URL stored here is an *override*, kept in providers.config and empty unless
// an operator sets one; with no override the bot uses its own const. That is
// why editing this page cannot break a venue that was working.

import { decryptSecret, encryptSecret, isEncrypted, maskSecret } from './credentials.js';

/**
 * @typedef {{ field: string, env: string, kind: string, required?: boolean }} CredentialSpec
 * @typedef {{ field: string, env?: string, default: string, required?: boolean, note?: string }} HostSpec
 * @typedef {{ code: string, name: string, credentials: CredentialSpec[], urls: HostSpec[] }} VenueSpec
 * @typedef {{ source: 'bot' | 'builtin', venues: Map<string, VenueSpec> }} Catalog
 */

const apiKey = (env) => ({ field: 'api_key', env, kind: 'api_key' });
const apiSecret = (env, kind) => ({ field: 'api_secret', env, kind });
const host = (url) => ({ field: 'base_url', default: url });

/** @type {VenueSpec[]} */
export const BUILTIN_CATALOG = [
  { code: 'nobitex', name: 'Nobitex', credentials: [apiKey('NOBITEX_API_KEY'), apiSecret('NOBITEX_API_SECRET', 'private_key')], urls: [host('https://apiv2.nobitex.ir')] },
  { code: 'wallex', name: 'Wallex', credentials: [apiKey('WALLEX_API_KEY')], urls: [host('https://api.wallex.ir/v1')] },
  { code: 'tabdeal', name: 'Tabdeal', credentials: [apiKey('TABDEAL_API_KEY'), apiSecret('TABDEAL_API_SECRET', 'signing_secret')], urls: [host('https://api1.tabdeal.org')] },
  { code: 'bitpin', name: 'Bitpin', credentials: [apiKey('BITPIN_API_KEY'), apiSecret('BITPIN_SECRET_KEY', 'login_secret')], urls: [host('https://api.bitpin.ir/backoffice/v1')] },
  {
    code: 'ramzinex', name: 'Ramzinex',
    credentials: [apiKey('RAMZINEX_API_KEY'), apiSecret('RAMZINEX_SECRET_KEY', 'login_secret')],
    urls: [
      { field: 'base_url', default: 'https://publicapi.ramzinex.com', note: 'Order book and currencies - no credentials' },
      { field: 'private_base_url', default: 'https://api.ramzinex.ir', note: 'Authenticated endpoints - geo-blocked to Iran' },
    ],
  },
  {
    code: 'abanprime', name: 'Aban Tether Prime',
    credentials: [apiKey('ABANPRIME_API_KEY'), apiSecret('ABANPRIME_SECRET_KEY', 'private_key')],
    urls: [{ field: 'base_url', env: 'ABANPRIME_BASE_URL', default: '', required: true, note: 'Aban does not publish a fixed host - the bot skips this venue without one' }],
  },
  {
    code: 'okex', name: 'OK-EX',
    credentials: [apiKey('OKEX_API_KEY'), apiSecret('OKEX_API_SECRET', 'signing_secret')],
    urls: [{ field: 'base_url', env: 'OKEX_BASE_URL', default: '', required: true, note: 'OK-EX does not publish a fixed host - the bot skips this venue without one' }],
  },
  { code: 'bit24', name: 'Bit24', credentials: [{ ...apiKey('BIT24_API_KEY'), required: true }], urls: [host('https://rest.bit24.cash')] },
  {
    code: 'tetherland', name: 'Tetherland',
    credentials: [{ field: 'api_key', env: 'TETHERLAND_API_KEY', kind: 'bearer_token' }],
    urls: [
      { field: 'base_url', env: 'TETHERLAND_BASE_URL', default: 'https://market.tetherland.com', note: 'Order book and trading' },
      { field: 'service_base_url', env: 'TETHERLAND_SERVICE_BASE_URL', default: 'https://service.tetherland.com', note: 'Balances' },
    ],
  },
];

// English names for error messages and logs; the page names each in its own language.
const CREDENTIAL_LABELS = {
  api_key: 'API key',
  signing_secret: 'Signing secret',
  private_key: 'Private key',
  login_secret: 'Login secret',
  bearer_token: 'Access token',
};
const HOST_LABELS = { base_url: 'API host', private_base_url: 'Private host', service_base_url: 'Service host' };

export const credentialLabel = (spec) => CREDENTIAL_LABELS[spec.kind] ?? spec.field;
export const hostLabel = (spec) => HOST_LABELS[spec.field] ?? spec.field;

const CODE_RE = /^[a-z0-9_-]{2,32}$/;
const FIELD_RE = /^[a-z][a-z0-9_]{0,63}$/;
const str = (v) => (typeof v === 'string' ? v : '');

/**
 * The bot's published catalogue, keeping only well-formed entries. Redis is
 * not an input to trust blindly: a field name from it becomes a key this
 * service writes into providers.config.
 */
function sanitizeCatalog(raw) {
  if (!Array.isArray(raw)) return [];
  const venues = [];
  for (const v of raw) {
    if (!v || !CODE_RE.test(str(v.code))) continue;
    const credentials = (Array.isArray(v.credentials) ? v.credentials : [])
      .filter((c) => c && FIELD_RE.test(str(c.field)))
      .map((c) => ({ field: c.field, env: str(c.env), kind: str(c.kind) || 'api_key', required: c.required === true }));
    const urls = (Array.isArray(v.urls) ? v.urls : [])
      .filter((u) => u && FIELD_RE.test(str(u.field)))
      .map((u) => ({ field: u.field, env: str(u.env), default: str(u.default), required: u.required === true, note: str(u.note) }));
    venues.push({ code: v.code, name: str(v.name) || v.code, credentials, urls });
  }
  return venues;
}

/**
 * The catalogue in force: the running bot's, or the builtin one while no bot
 * is publishing.
 * @returns {Catalog}
 */
export function catalogFrom(botConfig) {
  const published = sanitizeCatalog(botConfig?.catalog);
  const list = published.length ? published : BUILTIN_CATALOG;
  return { source: published.length ? 'bot' : 'builtin', venues: new Map(list.map((v) => [v.code, v])) };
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
export function providerView(row, { botInfo = null, catalog = catalogFrom(null) } = {}) {
  const code = row.code;
  const entry = catalog.venues.get(code);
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
      kind: field.kind,
      label: credentialLabel(field),
      env: field.env,
      required: Boolean(field.required),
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
      label: hostLabel(u),
      note: u.note || null,
      env: u.env || null,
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
