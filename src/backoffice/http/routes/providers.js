// Provider settings: which venues exist, which are active, and the credentials
// and hosts each one uses. The rows live in Postgres `providers`, the same
// table `marketbot seed` writes and RegisterAllFromDB reads at startup.
//
// This service still places no exchange call of its own. It encrypts a
// credential on the way in, serves only a mask on the way out, and asks the bot
// to re-read the table - the bot is the only process that decrypts one.
//
// Two things about activation. `is_active` is read by the bot when it builds
// its registry, so a change here is inert until the registry is rebuilt; every
// mutation therefore asks the bot to reload and reports whether it could. And
// deactivating is the only removal offered: `providers.id` is a foreign key
// from provider_symbol_map and hedge_orders, so deleting a venue would either
// fail or take its trading history with it.

import { CredentialsKeyError, credentialsAvailable } from '../../services/credentials.js';
import { NO_CACHE } from '../../../shared/utils/format.js';
import {
  CREDIT_FIELD,
  applyConfigPatch,
  catalogFrom,
  credentialLabel,
  hostLabel,
  providerView,
  validateBaseURL,
  validateCredit,
  validateName,
  validateSecret,
} from '../../services/providers.js';

export const INTENT_HEADER = 'x-marketbot-intent';
export const INTENT_VALUE = 'provider-settings';

// Rebuilding the registry health-checks nothing, but it does re-read the table
// and rebuild every provider; it is not a request the bot answers instantly.
const RELOAD_TIMEOUT_MS = 30_000;

/**
 * The same header the manual trade page sends, for the same reason: a header a
 * cross-origin form cannot set without a CORS preflight, which is what stops
 * another site riding the operator's session to rewrite an exchange key - on
 * top of the session cookie being SameSite=Strict.
 */
function requireIntent(req, reply) {
  if (req.headers[INTENT_HEADER] !== INTENT_VALUE) {
    reply.code(403).send({ error: `missing ${INTENT_HEADER} header - provider settings are only changed from the providers page` });
    return false;
  }
  return true;
}

// `providers` comes from `marketbot migrate`; say so rather than a raw pg error.
async function query(pg, sql, params) {
  try {
    return await pg.query(sql, params);
  } catch (err) {
    if (err.code === '42P01') {
      const e = new Error('the providers table does not exist yet - run `marketbot migrate`');
      e.statusCode = 503;
      throw e;
    }
    throw err;
  }
}

function normalizeCode(raw) {
  return String(raw ?? '').trim().toLowerCase();
}

/**
 * What the running bot says, read once per request: its view of each venue by
 * code (empty when no bot is publishing) - the only answer to "where is this
 * credential actually coming from", since the bot falls back to an environment
 * in another container - and the venue catalogue in force.
 */
async function botState(bot) {
  const cfg = await bot.config().catch(() => null);
  const infos = new Map((cfg?.providers ?? []).map((p) => [p.code, p]));
  return { infos, catalog: catalogFrom(cfg), publishing: cfg !== null };
}

/** The required hosts a venue has no value for: registration skips it without them. */
function missingHosts(view) {
  return view.urls.filter((u) => u.required && !u.effective).map((u) => u.label);
}

/** @param {import('fastify').FastifyInstance} app */
export default async function providerSettingsRoutes(app) {
  const { bot, pg } = app;

  async function loadRow(code) {
    const { rows } = await query(pg, 'SELECT * FROM providers WHERE code = $1', [code]);
    return rows[0] ?? null;
  }

  /**
   * Asks the bot to rebuild its registry from the table. Best effort on
   * purpose: the row is already saved, and a bot that is down must not make the
   * page report a failed edit. The page shows what came back so an operator
   * knows whether the change is live or waiting for a restart.
   */
  async function requestReload() {
    try {
      const result = await bot.call('providers.reload', {}, { timeoutMs: RELOAD_TIMEOUT_MS });
      return { ok: true, ...result };
    } catch (err) {
      // Redis being unreachable surfaces as an ioredis retry message, which
      // tells an operator nothing about what to go and look at. Everywhere else
      // that failure is an HTTP error the page shows as "the API is down"; here
      // it is a line in a panel next to a change that did save, so it has to
      // say which of the two is broken on its own.
      const unreachable = /max retries per request|ECONNREFUSED|ETIMEDOUT|Connection is closed/i.test(err.message);
      return {
        ok: false,
        error: unreachable
          ? 'Redis is unreachable from this service, so the bot could not be told - check REDIS_HOST/REDIS_PASSWORD'
          : err.message,
      };
    }
  }

  async function sendOne(reply, code, reload) {
    const row = await loadRow(code);
    const { infos, catalog } = await botState(bot);
    reply.header('cache-control', NO_CACHE);
    return { provider: providerView(row, { botInfo: infos.get(code) ?? null, catalog }), reload };
  }

  // Every row, plus the codes that could still be added and whether this
  // service is able to store a credential at all.
  app.get('/providers/settings', async (req, reply) => {
    const { rows } = await query(pg, 'SELECT * FROM providers ORDER BY code');
    const { infos, catalog, publishing } = await botState(bot);
    const present = new Set(rows.map((r) => r.code));

    reply.header('cache-control', NO_CACHE);
    return {
      providers: rows.map((r) => providerView(r, { botInfo: infos.get(r.code) ?? null, catalog })),
      count: rows.length,
      // Only codes the bot can build: anything else is a row that registration
      // logs as unknown and skips.
      available_codes: [...catalog.venues.values()].filter((v) => !present.has(v.code)).map((v) => ({ code: v.code, name: v.name })),
      catalog_source: catalog.source,
      credentials_available: credentialsAvailable(),
      bot_publishing: publishing,
    };
  });

  app.get('/providers/settings/:code', async (req, reply) => {
    const code = normalizeCode(req.params.code);
    const row = await loadRow(code);
    if (!row) return reply.code(404).send({ error: `no provider with code ${code}` });
    const { infos, catalog } = await botState(bot);
    reply.header('cache-control', NO_CACHE);
    return {
      provider: providerView(row, { botInfo: infos.get(code) ?? null, catalog }),
      credentials_available: credentialsAvailable(),
    };
  });

  // Adding a venue. Only a code with a Go package behind it, and the row starts
  // inactive: a venue whose credentials have not been entered yet would
  // otherwise be registered read-only on the next reload and start being
  // health-checked and polled.
  app.post('/providers/settings', async (req, reply) => {
    if (!requireIntent(req, reply)) return reply;
    const body = req.body ?? {};
    const code = normalizeCode(body.code);

    if (!code) return reply.code(400).send({ error: 'code is required' });
    const { catalog } = await botState(bot);
    const entry = catalog.venues.get(code);
    if (!entry) {
      return reply.code(400).send({
        error: `unknown provider code "${code}" - the bot registers only ${[...catalog.venues.keys()].join(', ')}, and a code without a Go package is skipped at startup`,
      });
    }
    if (await loadRow(code)) return reply.code(409).send({ error: `provider ${code} already exists - edit it instead` });

    const { value: name, error: nameError } = validateName(body.name ?? entry.name);
    if (nameError) return reply.code(400).send({ error: nameError });

    // The seeded column, which nothing reads. It is set to the package default
    // so the table is not misleading; the override that the bot honours is set
    // through the credentials endpoint.
    const baseURL = entry.urls[0]?.default ?? '';

    const { rows } = await query(
      pg,
      `INSERT INTO providers (code, name, base_url, is_active, config)
       VALUES ($1, $2, $3, false, '{}'::jsonb)
       RETURNING *`,
      [code, name, baseURL],
    );
    req.log.info({ provider: code }, 'provider added');
    reply.header('cache-control', NO_CACHE);
    return reply.code(201).send({ provider: providerView(rows[0], { botInfo: null, catalog }), reload: null });
  });

  // Rename, and activate or deactivate.
  app.patch('/providers/settings/:code', async (req, reply) => {
    if (!requireIntent(req, reply)) return reply;
    const code = normalizeCode(req.params.code);
    const row = await loadRow(code);
    if (!row) return reply.code(404).send({ error: `no provider with code ${code}` });

    const body = req.body ?? {};
    const sets = [];
    const params = [];
    const push = (col, value) => {
      params.push(value);
      sets.push(`${col} = $${params.length}`);
    };

    if (body.name !== undefined) {
      const { value, error } = validateName(body.name);
      if (error) return reply.code(400).send({ error });
      push('name', value);
    }
    if (body.is_active !== undefined) {
      if (typeof body.is_active !== 'boolean') return reply.code(400).send({ error: 'is_active must be true or false' });
      // Activating a venue the bot cannot build is a row that looks on and is
      // not: registration skips it and logs, which nobody reads at 3am.
      if (body.is_active) {
        const missing = missingHosts(providerView(row, { catalog: (await botState(bot)).catalog }));
        if (missing.length) {
          return reply.code(400).send({ error: `${code} cannot be activated without ${missing.join(', ')} - the bot skips it at registration` });
        }
      }
      push('is_active', body.is_active);
    }
    if (!sets.length) return reply.code(400).send({ error: 'nothing to update - send name or is_active' });

    params.push(code);
    await query(pg, `UPDATE providers SET ${sets.join(', ')}, updated_at = NOW() WHERE code = $${params.length}`, params);
    req.log.info({ provider: code, changes: Object.keys(body) }, 'provider settings updated');

    const reload = body.is_active === undefined ? null : await requestReload();
    return sendOne(reply, code, reload);
  });

  // Activate / deactivate as their own verbs, so the list page's toggle is one
  // unambiguous call rather than a PATCH whose body it has to assemble.
  for (const [suffix, active] of [['activate', true], ['deactivate', false]]) {
    app.post(`/providers/settings/:code/${suffix}`, async (req, reply) => {
      if (!requireIntent(req, reply)) return reply;
      const code = normalizeCode(req.params.code);
      const row = await loadRow(code);
      if (!row) return reply.code(404).send({ error: `no provider with code ${code}` });

      if (active) {
        const { catalog } = await botState(bot);
        if (!catalog.venues.has(code)) {
          return reply.code(400).send({ error: `${code} has no provider package in the bot - it would be skipped at registration` });
        }
        const missing = missingHosts(providerView(row, { catalog }));
        if (missing.length) {
          return reply.code(400).send({ error: `${code} cannot be activated without ${missing.join(', ')} - the bot skips it at registration` });
        }
      }

      await query(pg, 'UPDATE providers SET is_active = $1, updated_at = NOW() WHERE code = $2', [active, code]);
      req.log.info({ provider: code, is_active: active }, 'provider activation changed');
      return sendOne(reply, code, await requestReload());
    });
  }

  // Set one or more credentials and host overrides. Absent fields are left
  // alone; a field sent as null is cleared, which puts the venue back on its
  // package default host or on the bot's own environment credential.
  app.put('/providers/settings/:code/credentials', async (req, reply) => {
    if (!requireIntent(req, reply)) return reply;
    const code = normalizeCode(req.params.code);
    const row = await loadRow(code);
    if (!row) return reply.code(404).send({ error: `no provider with code ${code}` });

    const entry = (await botState(bot)).catalog.venues.get(code);
    if (!entry) return reply.code(400).send({ error: `${code} has no provider package in the bot - it takes no credentials` });

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'request body must be a JSON object' });
    }

    const secretFields = new Map(entry.credentials.map((f) => [f.field, f]));
    const urlFields = new Map(entry.urls.map((f) => [f.field, f]));
    const patch = {};

    for (const [field, raw] of Object.entries(body)) {
      if (secretFields.has(field)) {
        if (raw === null) {
          patch[field] = null;
          continue;
        }
        const { value, error } = validateSecret(raw);
        if (error) return reply.code(400).send({ error: `${credentialLabel(secretFields.get(field))}: ${error}` });
        patch[field] = { secret: value };
      } else if (field === CREDIT_FIELD) {
        if (raw === null) {
          patch[field] = null;
          continue;
        }
        const { value, error } = validateCredit(raw);
        if (error) return reply.code(400).send({ error: `credit: ${error}` });
        patch[field] = value ? { credit: value } : null;
      } else if (urlFields.has(field)) {
        const spec = urlFields.get(field);
        if (raw === null || String(raw).trim() === '') {
          if (spec.required && !spec.default) {
            return reply.code(400).send({ error: `${hostLabel(spec)} is required for ${code} - the bot skips the venue without it` });
          }
          patch[field] = null;
          continue;
        }
        const { value, error } = validateBaseURL(raw);
        if (error) return reply.code(400).send({ error: `${hostLabel(spec)}: ${error}` });
        patch[field] = { url: value };
      } else {
        return reply.code(400).send({
          error: `${code} has no field "${field}" - it takes ${[...secretFields.keys(), ...urlFields.keys(), CREDIT_FIELD].join(', ')}`,
        });
      }
    }
    if (!Object.keys(patch).length) return reply.code(400).send({ error: 'nothing to update' });

    let config;
    try {
      config = applyConfigPatch(row.config, patch);
    } catch (err) {
      if (err instanceof CredentialsKeyError) return reply.code(503).send({ error: err.message });
      throw err;
    }

    await query(pg, 'UPDATE providers SET config = $1::jsonb, updated_at = NOW() WHERE code = $2', [JSON.stringify(config), code]);
    // The fields, never the values - this line goes to a log an operator tails.
    req.log.info({ provider: code, fields: Object.keys(patch) }, 'provider credentials updated');

    return sendOne(reply, code, await requestReload());
  });

  // Clear one credential or host override.
  app.delete('/providers/settings/:code/credentials/:field', async (req, reply) => {
    if (!requireIntent(req, reply)) return reply;
    const code = normalizeCode(req.params.code);
    const field = String(req.params.field ?? '');
    const row = await loadRow(code);
    if (!row) return reply.code(404).send({ error: `no provider with code ${code}` });

    const entry = (await botState(bot)).catalog.venues.get(code);
    const spec = entry?.urls.find((u) => u.field === field);
    if (spec?.required && !spec.default) {
      return reply.code(400).send({ error: `${hostLabel(spec)} is required for ${code} - replace it rather than clearing it` });
    }
    const known = entry && (field === CREDIT_FIELD || [...entry.credentials, ...entry.urls].some((f) => f.field === field));
    if (!known) return reply.code(404).send({ error: `${code} has no field "${field}"` });

    const config = applyConfigPatch(row.config, { [field]: null });
    await query(pg, 'UPDATE providers SET config = $1::jsonb, updated_at = NOW() WHERE code = $2', [JSON.stringify(config), code]);
    req.log.info({ provider: code, field }, 'provider credential cleared');

    return sendOne(reply, code, await requestReload());
  });

  // Ask the bot to rebuild its registry without changing anything - for after a
  // bot restart, or when an earlier edit's reload could not be delivered.
  app.post('/providers/settings/reload', async (req, reply) => {
    if (!requireIntent(req, reply)) return reply;
    reply.header('cache-control', NO_CACHE);
    return { reload: await requestReload() };
  });
}
