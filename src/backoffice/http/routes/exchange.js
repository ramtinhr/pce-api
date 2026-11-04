import { canonicalAmount, eventResponse, requestKey } from '../../../shared/services/financialRequests.js';
// The exchange: the market page's order book, orders, trades and balances.
//
// Orders are matched by marketbot-engine (src/exchange there), which owns the
// `exchange` schema in Postgres. Users and their wallets are this service's
// (routes/users.js); here the market page trades for demo users and tops them
// up with test funds. Placing and cancelling go through Kafka
// (src/lib/exchange.js) and wait for the engine's answer; everything the page
// reads comes from Postgres, or live over the WebSocket at /exchange/ws.

import { config } from '../../../config.js';
import { readBalanceEntries, realBalances } from '../../services/balances.js';
import { NO_CACHE, parseIntParam } from '../../../shared/utils/format.js';
import {
  INTENT_HEADER,
  INTENT_VALUE,
  REJECTIONS,
  cancelOpenOrders,
  isSymbol,
  isUUID,
  normalizeOrderRequest,
} from '../../../shared/infrastructure/exchange.js';
import { exchangeDbError } from '../../../shared/domain/errors.js';
import { BALANCE_COLUMNS } from '../../../shared/services/wallets.js';

// What a demo user is credited per top-up: Toman, plus this much Toman's worth
// of the pair's base asset at the current price.
const FAUCET_TOMAN = 1_000_000_000;
const OPEN = ['open', 'partial'];

function requireIntent(req, reply) {
  if (req.headers[INTENT_HEADER] !== INTENT_VALUE) {
    reply.code(403).send({ error: `missing ${INTENT_HEADER} header - orders are only placed from the market page` });
    return false;
  }
  return true;
}

// The tables are created by marketbot-engine on start; say so rather than a raw pg error.
async function query(pg, sql, params) {
  try {
    return await pg.query(sql, params);
  } catch (err) {
    throw exchangeDbError(err);
  }
}

/** Throws unless the user exists and is a demo user; the dashboard trades for nobody else. */
async function requireDemoUser(pg, userId) {
  if (!isUUID(userId)) {
    const e = new Error('user_id must be a UUID');
    e.statusCode = 400;
    throw e;
  }
  const { rows } = await query(pg, 'SELECT id, username, display_name, is_demo FROM exchange.users WHERE id = $1', [userId]);
  if (!rows.length) {
    const e = new Error('no such exchange user');
    e.statusCode = 404;
    throw e;
  }
  if (!rows[0].is_demo) {
    const e = new Error('only demo users can be traded for from the dashboard');
    e.statusCode = 403;
    throw e;
  }
  return rows[0];
}

async function balancesOf(pg, userId) {
  const { rows } = await query(
    pg,
    `SELECT ${BALANCE_COLUMNS} FROM exchange.wallets WHERE user_id = $1 ORDER BY asset`,
    [userId],
  );
  return rows;
}

export const CANDLE_INTERVALS = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 };

// $1 symbol, $2 sampling step, $3 candle width, $4 from (epoch seconds).
// Candles start at $4, so one candle wider than the window is the whole
// window. The best bid and best ask are each the best across venues within
// one sampling step, as the engine's consolidated book would have them.
const midCandlesSQL = `
  WITH book AS (
    SELECT floor(extract(epoch FROM observed_at) / $2) * $2 AS at,
           MAX(best_bid) AS bid, MIN(best_ask) AS ask
    FROM ticker_snapshots
    WHERE symbol = $1 AND observed_at >= to_timestamp($4) AND best_bid > 0 AND best_ask > 0
    GROUP BY 1
  ), mids AS (
    SELECT at, floor((at - $4) / $3) * $3 + $4 AS bucket, (bid + ask) / 2 AS mid FROM book
  )
  SELECT bucket::bigint AS time,
         ((array_agg(mid ORDER BY at))[1])::float8 AS open,
         MAX(mid)::float8 AS high,
         MIN(mid)::float8 AS low,
         ((array_agg(mid ORDER BY at DESC))[1])::float8 AS close
  FROM mids GROUP BY bucket ORDER BY bucket`;

/** Traded volume per candle; none at all while the engine has not created its tables. */
async function tradeVolumes(pg, symbol, width, fromS) {
  try {
    const { rows } = await pg.query(
      `SELECT (floor((extract(epoch FROM executed_at) - $3) / $2) * $2 + $3)::bigint AS time,
              SUM(quantity)::float8 AS volume, SUM(price * quantity)::float8 AS quote_volume
       FROM exchange.trades WHERE symbol = $1 AND executed_at >= to_timestamp($3)
       GROUP BY 1`,
      [symbol, width, fromS],
    );
    return rows;
  } catch (err) {
    if (err.code === '42P01' || err.code === '3F000') return [];
    throw err;
  }
}

/** The engine's answer to a command, as an HTTP reply. */
function answer(reply, event, status) {
  if (event.rejected_reason) {
    const reason = event.rejected_reason;
    return reply.code(reason === 'internal_error' ? 502 : 409).send({ error: REJECTIONS[reason] ?? reason, reason, event });
  }
  return reply.code(status).send({ order: event.orders[0] ?? null, orders: event.orders, trades: event.trades, event });
}

/** @param {import('fastify').FastifyInstance} app */
export default async function exchangeRoutes(app) {
  const { pg, exchange, bot, redis } = app;

  // What mode the exchange trades in, and whether the bot would place its
  // venue orders: live mode needs both the engine and the bot switched on.
  app.get('/exchange/status', async (req, reply) => {
    const cfg = await bot.config().catch(() => null);
    reply.header('cache-control', NO_CACHE);
    return {
      kafka: exchange.status(),
      symbols: exchange.symbols(),
      trading_mode: exchange.tradingMode(),
      hedging: cfg ? { bot_running: true, ...(cfg.exchange_hedging ?? { available: false }) } : { bot_running: false },
    };
  });

  // Every pair the engine publishes a book for, plus what the bot trades, so a
  // pair shows up before its first book has arrived.
  app.get('/exchange/symbols', async (req, reply) => {
    const traded = (await bot.tradedSymbols().catch(() => null)) ?? [];
    const symbols = [...new Set([...exchange.symbols(), ...traded.filter(isSymbol)])].sort();
    reply.header('cache-control', NO_CACHE);
    return { symbols };
  });

  app.get('/exchange/depth/:symbol', async (req, reply) => {
    const { symbol } = req.params;
    if (!isSymbol(symbol)) return reply.code(400).send({ error: 'unknown symbol' });
    reply.header('cache-control', NO_CACHE);
    return { depth: exchange.depth(symbol) };
  });

  app.get('/exchange/users', async (req, reply) => {
    const { rows: users } = await query(
      pg,
      `SELECT id, username, display_name, is_demo, status, created_at FROM exchange.users
        WHERE is_demo AND status <> 'closed' ORDER BY username`,
    );
    const { rows: balances } = await query(
      pg,
      `SELECT user_id, ${BALANCE_COLUMNS} FROM exchange.wallets WHERE user_id = ANY($1::uuid[]) ORDER BY asset`,
      [users.map((u) => u.id)],
    );
    reply.header('cache-control', NO_CACHE);
    return { users: users.map((u) => ({ ...u, balances: balances.filter((b) => b.user_id === u.id) })) };
  });

  // The bot's real balances, summed per asset across exchanges with the split
  // per venue: what the market page shows and trades against in live mode.
  app.get('/exchange/real-balances', async (req, reply) => {
    reply.header('cache-control', NO_CACHE);
    return { trading_mode: exchange.tradingMode(), ...realBalances(await readBalanceEntries(redis)) };
  });

  app.get('/exchange/users/:id/balances', async (req, reply) => {
    await requireDemoUser(pg, req.params.id);
    reply.header('cache-control', NO_CACHE);
    return { balances: await balancesOf(pg, req.params.id) };
  });

  // Test funds for a demo user: two wallet credits, recorded in the ledger as
  // from the faucet. A credit only adds to `available`, so it can never
  // conflict with what the engine has locked.
  app.post('/exchange/users/:id/faucet', async (req, reply) => {
    if (!requireIntent(req, reply)) return reply;
    const key=requestKey(req.headers['idempotency-key']);
    const user = await requireDemoUser(pg, req.params.id);
    const symbol = String(req.body?.symbol ?? '').toUpperCase();
    if (!isSymbol(symbol)) return reply.code(400).send({ error: 'symbol must be a Toman pair such as USDT_IRT' });

    // Live mode trades the bot's real money, so there is nothing to top up -
    // and test funds are what let a user send real venue orders on money the
    // account never had.
    if (exchange.tradingMode() === 'live') {
      return reply.code(403).send({ error: "test funds are off in live mode - orders here spend the bot's real exchange balances" });
    }

    const base = symbol.split('_')[0];
    const depth = exchange.depth(symbol);
    // What the coin is worth now: the book's mid, one side of it, and only then
    // the last trade - which on a quiet pair can be hours old.
    const bestAsk = Number(depth?.asks?.[0]?.price) || 0;
    const bestBid = Number(depth?.bids?.[0]?.price) || 0;
    const reference = (bestAsk && bestBid ? (bestAsk + bestBid) / 2 : bestAsk || bestBid) || Number(depth?.last_price) || 0;
    const baseAmount = reference > 0 ? (FAUCET_TOMAN / reference).toFixed(8) : '1000';

    const actor = `admin:${req.admin.username}`;
    const result=await app.wallets.faucet(user.id,symbol,baseAmount,String(FAUCET_TOMAN),actor,key);
    app.exchangeHub.balancesChanged(user.id,result.balances);
    return result;
  });

  app.get('/exchange/orders', async (req, reply) => {
    const { user_id: userId, symbol, scope = 'open' } = req.query;
    if (!isUUID(userId)) return reply.code(400).send({ error: 'user_id must be a UUID' });
    if (symbol && !isSymbol(symbol)) return reply.code(400).send({ error: 'unknown symbol' });
    if (!['open', 'history', 'all'].includes(scope)) return reply.code(400).send({ error: 'scope must be open, history or all' });
    const limit = parseIntParam(req.query.limit, { max: 500, fallback: 100 });

    const params = [userId];
    let where = 'user_id = $1';
    if (symbol) where += ` AND symbol = $${params.push(symbol)}`;
    if (scope === 'open') where += ` AND status = ANY($${params.push(OPEN)})`;
    if (scope === 'history') where += ` AND NOT status = ANY($${params.push(OPEN)})`;
    const { rows } = await query(
      pg,
      `SELECT id, user_id, symbol, side, price, quantity, filled_quantity, filled_quote, status, created_at, updated_at
       FROM exchange.orders WHERE ${where} ORDER BY created_at DESC LIMIT $${params.push(limit)}`,
      params,
    );
    reply.header('cache-control', NO_CACHE);
    return { orders: rows, count: rows.length };
  });

  // Market trades for a pair, or one user's trades when user_id is given.
  app.get('/exchange/trades', async (req, reply) => {
    const { user_id: userId, symbol } = req.query;
    if (symbol && !isSymbol(symbol)) return reply.code(400).send({ error: 'unknown symbol' });
    if (userId && !isUUID(userId)) return reply.code(400).send({ error: 'user_id must be a UUID' });
    if (!symbol && !userId) return reply.code(400).send({ error: 'give a symbol, a user_id, or both' });
    const limit = parseIntParam(req.query.limit, { max: 500, fallback: 50 });

    const params = [];
    const clauses = [];
    if (symbol) clauses.push(`symbol = $${params.push(symbol)}`);
    if (userId) clauses.push(`(buy_user_id = $${params.push(userId)} OR sell_user_id = $${params.length})`);
    const { rows } = await query(
      pg,
      `SELECT id, symbol, price, quantity, taker_side, buy_order_id, sell_order_id, buy_user_id, sell_user_id, venue, venue_order_id, executed_at
       FROM exchange.trades WHERE ${clauses.join(' AND ')} ORDER BY seq DESC LIMIT $${params.push(limit)}`,
      params,
    );
    reply.header('cache-control', NO_CACHE);
    return { trades: rows, count: rows.length };
  });

  // Candles for the market page's chart, and the pair's last 24 hours.
  //
  // Price is the market price the page shows - the midpoint of the best bid
  // and best ask across every venue - taken from the bot's recorded top of
  // book (ticker_snapshots), because on this exchange the books move all the
  // time and trades are occasional: candles of trades alone would be mostly
  // gaps. Volume is what traded here, from exchange.trades.
  app.get('/exchange/candles', async (req, reply) => {
    const symbol = String(req.query.symbol ?? '');
    if (!isSymbol(symbol)) return reply.code(400).send({ error: 'unknown symbol' });
    const interval = String(req.query.interval ?? '15m');
    const width = CANDLE_INTERVALS[interval];
    if (!width) return reply.code(400).send({ error: `unknown interval "${interval}"`, intervals: Object.keys(CANDLE_INTERVALS) });
    const limit = parseIntParam(req.query.limit, { max: 1000, fallback: 500 });

    const nowS = Math.floor(Date.now() / 1000);
    const fromS = (Math.floor(nowS / width) - limit + 1) * width;
    const dayS = nowS - 86400;
    // Venues are sampled at the recording interval; one consolidated book per step.
    const step = (await bot.config().catch(() => null))?.ticker_record_interval_s || config.tickerHistoryIntervalSeconds || 10;

    const [candles, volumes, day, dayVolume] = await Promise.all([
      pg.query(midCandlesSQL, [symbol, step, width, fromS]),
      tradeVolumes(pg, symbol, width, fromS),
      pg.query(midCandlesSQL, [symbol, step, 86400 * 2, dayS]),
      tradeVolumes(pg, symbol, 86400 * 2, dayS),
    ]);

    const byTime = new Map(volumes.map((v) => [Number(v.time), v]));
    const rows = candles.rows.map((c) => {
      const v = byTime.get(Number(c.time));
      return {
        time: Number(c.time),
        open: c.open, high: c.high, low: c.low, close: c.close,
        volume: v ? v.volume : 0,
        quote_volume: v ? v.quote_volume : 0,
      };
    });

    // One candle two days wide from 24h ago holds exactly the last 24 hours.
    const d = day.rows[0];
    const summary = d ? {
      open: d.open, high: d.high, low: d.low, close: d.close,
      change_pct: d.open ? ((d.close - d.open) / d.open) * 100 : 0,
      volume: dayVolume[0]?.volume ?? 0,
      quote_volume: dayVolume[0]?.quote_volume ?? 0,
    } : null;

    reply.header('cache-control', NO_CACHE);
    return { symbol, interval, bucket_seconds: width, candles: rows, summary };
  });

  app.post('/exchange/orders', async (req, reply) => {
    if (!requireIntent(req, reply)) return reply;
    const { value, error } = normalizeOrderRequest(req.body);
    if (error) return reply.code(400).send({ error });
    const key=requestKey(req.headers['idempotency-key']);
    value.price=canonicalAmount(value.price); value.quantity=canonicalAmount(value.quantity);
    value.user_id=value.user_id.toLowerCase();
    const response=await app.financialRequests.external(key,{...value,actor:`admin:${req.admin.username}`},async receipt=>{
      try { await requireDemoUser(pg,value.user_id); } catch(err) { if(err.statusCode>=400 && err.statusCode<500) return {status:err.statusCode,body:{error:err.message}}; throw err; }

    // In live mode the order is paid for with the bot's real exchange money, so
    // it is bounded by that - not by the demo user's balance inside the engine.
    // The sum across venues is the ceiling here; each venue order is also
    // checked against that venue's own wallet by the bot before it is sent.
    if (exchange.tradingMode() === 'live') {
      const { balances } = realBalances(await readBalanceEntries(redis));
      const [base] = value.symbol.split('_');
      const asset = value.side === 'buy' ? 'IRT' : base;
      const need = value.side === 'buy' ? Number(value.price) * Number(value.quantity) : Number(value.quantity);
      const have = balances.find((b) => b.asset === asset)?.available ?? 0;
      if (need > have) {
        req.log.warn({ exchange_order: value, asset, need, have }, 'exchange: live order exceeds real balance');
        return {status:409,body:{
          error: `this order needs ${need} ${asset === 'IRT' ? 'Toman' : asset} and the bot's real balance across all exchanges is ${have}`,
          reason: 'insufficient_real_balance',
        }};
      }
    }

    req.log.info({ exchange_order: value }, 'exchange: order submitted');
    return eventResponse(await exchange.place({...value,command_id:receipt.command_id,order_id:receipt.order_id}),201,receipt.id);
    });
    return reply.code(response.status).send(response.body);
  });

  app.get('/exchange/order-requests/:id',async(req,reply)=>{
    if(!isUUID(req.params.id)) return reply.code(400).send({error:'request id must be a UUID'});
    let receipt=await app.financialRequests.get(req.params.id);
    if(receipt.operation!=='exchange.place') return reply.code(404).send({error:'order request not found'});
    await app.financialRequests.reconcile(receipt);
    receipt=await app.financialRequests.get(req.params.id);
    return {request_id:receipt.id,order_id:receipt.order_id,status:receipt.status,result:receipt.response_body,response_status:receipt.response_status};
  });

  app.post('/exchange/orders/:id/cancel', async (req, reply) => {
    if (!requireIntent(req, reply)) return reply;
    const { id } = req.params;
    const userId = req.body?.user_id;
    if (!isUUID(id)) return reply.code(400).send({ error: 'order id must be a UUID' });
    await requireDemoUser(pg, userId);

    const { rows } = await query(pg, 'SELECT symbol FROM exchange.orders WHERE id = $1 AND user_id = $2', [id, userId]);
    if (!rows.length) return reply.code(404).send({ error: REJECTIONS.order_not_found, reason: 'order_not_found' });
    return answer(reply, await exchange.cancel({ symbol: rows[0].symbol, order_id: id, user_id: userId }), 200);
  });

  // Cancels every open order of a user (on one pair, if given). One command per
  // order; the page shows what each did.
  app.post('/exchange/orders/cancel-all', async (req, reply) => {
    if (!requireIntent(req, reply)) return reply;
    const userId = req.body?.user_id;
    const symbol = req.body?.symbol;
    await requireDemoUser(pg, userId);
    if (symbol && !isSymbol(symbol)) return reply.code(400).send({ error: 'unknown symbol' });
    try {
      return await cancelOpenOrders({ pg, exchange, userId, symbol });
    } catch (err) {
      throw exchangeDbError(err);
    }
  });

  // ---- Live ----------------------------------------------------------------

  // Client -> server: {"type": "subscribe", "symbol": "USDT_IRT", "user_id": "<uuid>"},
  // sent again to switch. Server -> client: "status", "depth" (the pair's book),
  // "trades" (new market trades on the pair), "user" (the user's orders and
  // trades an event changed) and "balances".
  app.get('/exchange/ws', { websocket: true }, (socket) => {
    const client = { socket, symbol: null, userId: null };
    app.exchangeHub.add(client);
    // A quiet pair sends nothing for a while; proxies (Cloudflare: 100s) close
    // a connection that says nothing at all.
    const ping = setInterval(() => socket.ping(), 30_000);
    socket.on('close', () => {
      clearInterval(ping);
      app.exchangeHub.remove(client);
    });
    socket.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (msg?.type !== 'subscribe') return;
      client.symbol = isSymbol(msg.symbol) ? msg.symbol : null;
      client.userId = isUUID(msg.user_id) ? msg.user_id : null;
      app.exchangeHub.snapshot(client);
    });
    app.exchangeHub.send(client, { type: 'status', kafka: exchange.status() });
  });
}
