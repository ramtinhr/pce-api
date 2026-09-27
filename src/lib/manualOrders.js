// Request shaping for the manual trade page. The bot validates again
// (arbitrage.ManualOrderRequest.Normalize) and is the check that matters; this
// one exists so a malformed request never spends a job, and so the error names
// the field the page got wrong.

// Placing and cancelling need this header. It is not a secret: a header a page
// on another origin cannot add without a CORS preflight is what stops a
// cross-site form - which the browser would send with the operator's cached
// basic-auth credentials - from placing an order.
export const INTENT_HEADER = 'x-marketbot-intent';
export const INTENT_VALUE = 'manual-order';

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

function optionalPositive(body, field, errors) {
  const raw = body[field];
  if (raw === undefined || raw === null || raw === '' || raw === 0) return 0;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    errors.push(`${field} must be a positive number`);
    return 0;
  }
  return n;
}

/**
 * Validates a manual order body against the bot's published config and returns
 * it in the bot's field names.
 *
 * @param {object} body
 * @param {object} cfg the bot config snapshot
 * @param {{ place?: boolean }} opts place requires the idempotency key
 * @returns {{ value?: object, error?: string }}
 */
export function normalizeManualRequest(body, cfg, { place = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'request body must be a JSON object' };
  }
  const errors = [];

  const symbol = String(body.symbol ?? '').trim().toUpperCase();
  if (!(cfg.traded_symbols ?? []).includes(symbol)) errors.push(`symbol must be one of ${(cfg.traded_symbols ?? []).join(', ')}`);

  const side = String(body.side ?? '').trim().toLowerCase();
  if (side !== 'buy' && side !== 'sell') errors.push('side must be buy or sell');

  const price = optionalPositive(body, 'price', errors);
  const quantity = optionalPositive(body, 'quantity', errors);
  if (!errors.some((e) => /price|quantity/.test(e)) && price === 0 && quantity === 0) {
    errors.push('give a price, a volume, or both');
  }

  let providers = [];
  if (body.providers !== undefined && body.providers !== null) {
    if (!Array.isArray(body.providers)) {
      errors.push('providers must be a list of venue codes');
    } else {
      const known = new Set((cfg.providers ?? []).map((p) => p.code));
      providers = [...new Set(body.providers.map((p) => String(p).trim().toLowerCase()).filter(Boolean))];
      const unknown = providers.filter((p) => !known.has(p));
      if (unknown.length) errors.push(`unknown provider(s): ${unknown.join(', ')}`);
    }
  }

  const cancelAfter = body.cancel_after_seconds ?? 0;
  if (!Number.isInteger(cancelAfter) || cancelAfter < 0 || cancelAfter > 86_400) {
    errors.push('cancel_after_seconds must be a whole number between 0 and 86400');
  }

  const value = {
    symbol,
    side,
    price,
    quantity,
    providers,
    rest_remainder: body.rest_remainder === true && price > 0 && quantity > 0,
    cancel_after_seconds: Number.isInteger(cancelAfter) ? cancelAfter : 0,
  };

  if (place) {
    const id = String(body.client_request_id ?? '');
    if (!REQUEST_ID_RE.test(id)) errors.push('client_request_id must be 8-64 letters, digits, - or _');
    value.client_request_id = id;
    value.expected_avg_price = optionalPositive(body, 'expected_avg_price', errors);
    value.expected_quantity = optionalPositive(body, 'expected_quantity', errors);
    value.max_slippage_pct = optionalPositive(body, 'max_slippage_pct', errors);
    // Placing without a preview is placing blind: the page always has one.
    if (value.expected_avg_price === 0 || value.expected_quantity === 0) {
      errors.push('preview the order first - expected_avg_price and expected_quantity come from the preview');
    }
  }

  return errors.length ? { error: errors.join('; ') } : { value };
}

/** A manual_orders row without the stored plan, which only the detail view needs. */
export function orderSummary(row) {
  const { plan, ...rest } = row;
  if (!rest.error_message) delete rest.error_message;
  // A refused order sent nothing, so it has no legs to explain it - the answer
  // is each venue's reason in the live plan it was refused on.
  if (rest.status === 'refused') rest.venue_reasons = venueReasons(plan);
  return rest;
}

/** Each venue the plan left out, and why. [] for a missing or unreadable plan. */
export function venueReasons(planJSON) {
  try {
    const plan = planJSON ? JSON.parse(planJSON) : null;
    return (plan?.venues ?? [])
      .filter((v) => v.excluded)
      .map((v) => ({ provider: v.provider, reason: v.excluded }));
  } catch {
    return [];
  }
}

/** The detail view: the stored plan parsed back into JSON. */
export function orderDetail(row) {
  const out = { ...row };
  try {
    out.plan = row.plan ? JSON.parse(row.plan) : null;
  } catch {
    out.plan = null;
  }
  if (!out.error_message) delete out.error_message;
  return out;
}
