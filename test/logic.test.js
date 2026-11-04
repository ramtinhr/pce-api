import assert from 'node:assert/strict';
import { test } from 'node:test';

import { findArbitrageOpportunities } from '../src/backoffice/services/arbitrage.js';
import { BotClient } from '../src/shared/infrastructure/bot.js';
import { csvField, goFloat, goTimestampInOwnZone, parseGoBool, parseIntParam } from '../src/shared/utils/format.js';
import { isStale } from '../src/shared/infrastructure/prices.js';
import { bestPrice } from '../src/backoffice/services/projection.js';
import { statusFor } from '../src/backoffice/services/reconciliation.js';
import { dailyProfitFromRows, trackedAssets, verifiedTradesFromRows } from '../src/backoffice/services/snapshots.js';
import { bucketWidthSeconds } from '../src/backoffice/services/tickerHistory.js';

const cfg = {
  fees: { nobitex: 0.25, wallex: 0.3 },
  default_fee_pct: 0.3,
  min_trade_notional_toman: 460000,
  trade_amount_usdt: 2,
};

test('feeFor resolves case-insensitively and charges unmapped venues the default', () => {
  assert.equal(BotClient.feeFor(cfg, ' Nobitex '), 0.25);
  assert.equal(BotClient.feeFor(cfg, 'somewhere-new'), 0.3);
});

test('arbitrage fees are a percentage of traded value, not quantity', () => {
  const now = Date.parse('2026-09-14T10:00:00Z');
  const ts = new Date(now).toISOString();
  const tickers = {
    USDT_IRT: {
      nobitex: { BestBid: 229000, BestAsk: 230000, BidSize: 10, AskSize: 5, Timestamp: ts },
      wallex: { BestBid: 232000, BestAsk: 233000, BidSize: 3, AskSize: 7, Timestamp: ts },
    },
  };
  const [opp, ...rest] = findArbitrageOpportunities(tickers, cfg, 0.1, 2, now);
  assert.equal(rest.length, 0, 'the losing direction is under min_profit');
  assert.equal(opp.buy_provider, 'nobitex');
  assert.equal(opp.sell_provider, 'wallex');

  const feePerUnit = 230000 * 0.0025 + 232000 * 0.003;
  assert.equal(opp.fees, feePerUnit * 2);
  assert.equal(opp.profit_after_fees, (2000 - feePerUnit) * 2);
  // raw - fees == profit, all as shares of the buy notional.
  assert.ok(Math.abs(opp.raw_spread_pct - opp.total_fee_pct - opp.profit_pct) < 1e-9);
  assert.equal(opp.max_amount, 3);
  assert.equal(opp.min_amount, 2);
});

// The 2026-10-03 screenshot: 0.08 USDT at the best levels, multiplied out to $5,
// advertised 2,555 Toman. At real depth it nets ~41 and is not a trade.
test('arbitrage prices at real depth and lists only routes netting the Toman floor', () => {
  const now = Date.parse('2026-10-03T08:50:00Z');
  const ts = new Date(now).toISOString();
  const live = {
    fees: { ramzinex: 0.2, nobitex: 0.25 },
    default_fee_pct: 0.3,
    trade_amount_usdt: 5,
    trade_amount_max_usd: 5,
    min_profit_toman: 180,
    order_limits: { USDT_IRT: [{ provider: 'ramzinex', min_order_qty: 0.43, tradable: true }, { provider: 'nobitex', min_order_qty: 0, tradable: true }] },
  };
  const thin = {
    USDT_IRT: {
      ramzinex: { BestBid: 264000, BestAsk: 265548.5, Asks: [{ Price: 265548.5, Size: 0.08 }, { Price: 267800, Size: 40 }], Bids: [{ Price: 264000, Size: 40 }], Timestamp: ts },
      nobitex: { BestBid: 267258, BestAsk: 268000, Bids: [{ Price: 267258, Size: 0.08 }, { Price: 265000, Size: 40 }], Asks: [{ Price: 268000, Size: 40 }], Timestamp: ts },
    },
  };
  assert.deepEqual(findArbitrageOpportunities(thin, live, -Infinity, 5, now, { minProfitToman: 180 }), []);

  // The what-if view still shows it, priced at the 0.08 that pays.
  const [whatIf] = findArbitrageOpportunities(thin, live, 0, 5, now);
  assert.ok(Math.abs(whatIf.min_amount - 0.08) < 1e-9);
  assert.ok(whatIf.profit_after_fees < 180);
  assert.equal(whatIf.placeable, false, '0.08 is under ramzinex\'s 0.43 minimum');

  // Deep enough to take 3 USDT of the edge: listed, sized there, profit real.
  const deep = structuredClone(thin);
  deep.USDT_IRT.ramzinex.Asks[0].Size = 3;
  deep.USDT_IRT.nobitex.Bids[0].Size = 3;
  const [opp, ...rest] = findArbitrageOpportunities(deep, live, -Infinity, 5, now, { minProfitToman: 180 });
  assert.equal(rest.length, 0);
  assert.equal(opp.buy_provider, 'ramzinex');
  assert.ok(Math.abs(opp.min_amount - 3) < 1e-9, 'sized to where the books stop paying, not the $5 draw');
  const want = 3 * (267258 * (1 - 0.0025) - 265548.5 * (1 + 0.002));
  assert.ok(Math.abs(opp.profit_after_fees - want) < 1e-6);
  assert.ok(opp.profit_after_fees >= 180);
});

test('arbitrage skips stale quotes', () => {
  const now = Date.parse('2026-09-14T10:00:00Z');
  const tickers = {
    USDT_IRT: {
      nobitex: { BestBid: 1, BestAsk: 100, Timestamp: new Date(now).toISOString() },
      wallex: { BestBid: 200, BestAsk: 201, Timestamp: new Date(now - 31_000).toISOString() },
    },
  };
  assert.deepEqual(findArbitrageOpportunities(tickers, cfg, -1000, 2, now), []);
  assert.equal(isStale({ Timestamp: 'garbage' }), true);
});

test('best price is unknown, not zero, when a venue publishes no size', () => {
  const p = { top_ask: 100, top_bid: 110, top_ask_size: 0, top_bid_size: 5, buy_fee_pct: 0.25, sell_fee_pct: 0.25 };
  const bp = bestPrice(p);
  assert.equal(bp.known, false);
  assert.equal(bp.placeable, 'unknown');
});

test('best price nets fees from the top-of-book spread at the projected fraction', () => {
  const p = {
    top_ask: 100,
    top_bid: 110,
    top_ask_size: 4,
    top_bid_size: 10,
    buy_fee_pct: 0.25,
    sell_fee_pct: 0.3,
    projected_fraction: 0, // an old row: falls back to 0.70
    projected_amount: 1,
    placeable: true,
  };
  const bp = bestPrice(p);
  assert.equal(bp.matched_qty, 4);
  assert.ok(Math.abs(bp.amount - 2.8) < 1e-12);
  const net = 2.8 * 10 - (2.8 * 100 * 0.25) / 100 - (2.8 * 110 * 0.3) / 100;
  assert.ok(Math.abs(bp.net - net) < 1e-9);
  assert.equal(bp.placeable, 'yes');
});

test('ticker history buckets stay under the point cap and never below the recording interval', () => {
  assert.equal(bucketWidthSeconds(3600, 10), 10);
  assert.equal(bucketWidthSeconds(6 * 3600, 10), 60);
  assert.equal(bucketWidthSeconds(7 * 24 * 3600, 10), 1800);
  assert.equal(bucketWidthSeconds(60, 45), 60, 'snapped up to a round step');
  assert.equal(bucketWidthSeconds(10 * 365 * 24 * 3600, 10), 86400);
});

test('reconciliation flags drift only past the threshold', () => {
  assert.equal(statusFor(0, 0, 0), 'ok');
  assert.equal(statusFor(100, 95, 5), 'ok');
  assert.equal(statusFor(100, 80, 20), 'mismatch');
});

test('verified profit excludes trades whose snapshots covered different providers', () => {
  const at = (s) => new Date(`2026-09-10T${s}Z`);
  const row = (execution_id, reason, provider, asset, total, t) => ({ execution_id, reason, provider, asset, total, created_at: at(t) });
  const rows = [
    row('a', 'pre_arbitrage', 'nobitex', 'USDT', 10, '10:00:00'),
    row('a', 'pre_arbitrage', 'nobitex', 'IRT', 1000, '10:00:00'),
    row('a', 'post_arbitrage', 'nobitex', 'USDT', 10.01, '10:01:00'),
    row('a', 'post_arbitrage', 'nobitex', 'IRT', 990, '10:01:00'),
    // b's post reading lost a provider: a phantom whole-balance movement.
    row('b', 'pre_arbitrage', 'nobitex', 'USDT', 10, '11:00:00'),
    row('b', 'pre_arbitrage', 'wallex', 'USDT', 50, '11:00:00'),
    row('b', 'post_arbitrage', 'nobitex', 'USDT', 10, '11:01:00'),
    // c never got its post snapshot.
    row('c', 'pre_arbitrage', 'nobitex', 'USDT', 10, '12:00:00'),
  ];

  const [day] = dailyProfitFromRows(rows);
  assert.equal(day.date, '2026-09-10');
  assert.equal(day.trades, 1);
  assert.equal(day.excluded_trades, 1);
  assert.ok(Math.abs(day.usdt - 0.01) < 1e-9);
  assert.equal(day.irt, -10);

  const trades = verifiedTradesFromRows(rows);
  assert.deepEqual(trades.map((t) => [t.execution_id, t.reliable]), [['b', false], ['a', true]]);
});

test('tracked assets come from the traded pairs plus whatever was recorded', () => {
  assert.deepEqual(trackedAssets(['BTC_IRT', 'USDT_IRT'], { DOGE: 1 }), ['BTC', 'DOGE', 'IRT', 'USDT']);
  assert.deepEqual(trackedAssets(null), ['IRT']);
});

test('formatting matches Go', () => {
  assert.equal(goFloat(1.5e-7), '0.00000015');
  assert.equal(goFloat(-2.345e-10), '-0.0000000002345');
  assert.equal(goFloat(1e21), '1000000000000000000000');
  assert.equal(goFloat(230000.5), '230000.5');
  assert.equal(csvField('a,b'), '"a,b"');
  assert.equal(csvField('say "hi"'), '"say ""hi"""');
  assert.equal(csvField(' lead'), '" lead"');
  assert.equal(csvField('plain'), 'plain');
  assert.equal(goTimestampInOwnZone('2026-09-14T06:16:45.123456789Z'), '2026-09-14 06:16:45');
  assert.equal(goTimestampInOwnZone('2026-09-14T09:46:45.1+03:30'), '2026-09-14 09:46:45');
  assert.equal(parseGoBool('T'), true);
  assert.equal(parseGoBool('yes'), null);
  assert.equal(parseIntParam('abc', { fallback: 50 }), 50);
  assert.equal(parseIntParam('501', { max: 500, fallback: 50 }), 50);
  assert.equal(parseIntParam('0', { fallback: 50 }), 50);
});

test('provider quotes: both sides, net of each venue fee, best route after fees', async () => {
  const { buildProviderQuotes } = await import('../src/backoffice/services/providerQuotes.js');
  const now = Date.parse('2026-09-26T10:00:00Z');
  const at = (ageS) => new Date(now - ageS * 1000).toISOString();
  const quoteCfg = {
    fees: { tabdeal: 0.28, ramzinex: 0.25, bitpin: 0.25 },
    default_fee_pct: 0.45,
    trade_notional_toman: 460000,
    min_profit_toman: 180,
    providers: [
      { code: 'tabdeal', circuit_state: 'closed', max_ticker_age_s: 20 },
      { code: 'ramzinex', circuit_state: 'closed', max_ticker_age_s: 20 },
      // Polled slowly: 40s old is fresh by its own limit, stale by the 30s TTL.
      { code: 'bitpin', circuit_state: 'closed', max_ticker_age_s: 60 },
      { code: 'wallex', circuit_state: 'open' },
    ],
  };
  const tickers = {
    tabdeal: { BestBid: 233300, BestAsk: 233350, BidSize: 1, AskSize: 2, Timestamp: at(2) },
    ramzinex: { BestBid: 235000, BestAsk: 235100, BidSize: 3, AskSize: 4, Timestamp: at(2) },
    bitpin: { BestBid: 233500, BestAsk: 233600, BidSize: 0, AskSize: 0, Timestamp: at(40) },
  };

  const { providers, best_route: route } = buildProviderQuotes({ tickers, cfg: quoteCfg, now });
  const by = Object.fromEntries(providers.map((p) => [p.code, p]));

  assert.deepEqual(providers.map((p) => p.code), ['bitpin', 'ramzinex', 'tabdeal', 'wallex']);
  assert.equal(by.tabdeal.ask_net, 233350 * 1.0028);
  assert.equal(by.ramzinex.bid_net, 235000 * 0.9975);
  assert.equal(by.bitpin.status, 'live', 'judged against its own staleness limit, not the 30s TTL');
  assert.equal(by.wallex.status, 'circuit_open');
  assert.equal(by.wallex.has_quote, false);
  assert.ok(by.tabdeal.best_to_buy && by.ramzinex.best_to_sell);

  assert.equal(route.buy_provider, 'tabdeal');
  assert.equal(route.sell_provider, 'ramzinex');
  // The executor's profitPctOf: (bid(1-sf) - ask(1+bf)) / ask.
  const pct = ((235000 * 0.9975 - 233350 * 1.0028) / 233350) * 100;
  assert.ok(Math.abs(route.profit_pct - pct) < 1e-9);
  assert.ok(Math.abs(route.trade_profit_toman - (pct / 100) * 460000) < 1e-6);
  assert.equal(route.clears_min_profit, true);
});

test('provider quotes: a stale or tripped venue is shown but never routed through', async () => {
  const { buildProviderQuotes } = await import('../src/backoffice/services/providerQuotes.js');
  const now = Date.parse('2026-09-26T10:00:00Z');
  const quoteCfg = { fees: {}, default_fee_pct: 0.3, providers: [{ code: 'a' }, { code: 'b', circuit_state: 'open' }] };
  const tickers = {
    a: { BestBid: 100, BestAsk: 101, Timestamp: new Date(now - 60_000).toISOString() },
    b: { BestBid: 200, BestAsk: 201, Timestamp: new Date(now).toISOString() },
  };
  const { providers, best_route: route } = buildProviderQuotes({ tickers, cfg: quoteCfg, now });
  assert.equal(providers.find((p) => p.code === 'a').status, 'stale');
  assert.equal(providers.find((p) => p.code === 'b').status, 'circuit_open');
  assert.equal(route, null);
  assert.ok(providers.every((p) => !p.best_to_buy && !p.best_to_sell));
});

test('a trade is sized in dollars: 2 USDT on USDT_IRT, $2 of the coin elsewhere', async () => {
  const { tradeQuantity } = await import('../src/backoffice/services/arbitrage.js');
  const live = { usdt_rate_toman: 233000, trade_amount_usdt: 2, trade_notional_toman: 466000 };
  assert.equal(tradeQuantity('USDT_IRT', 233150, 2, live), 2);
  assert.equal(tradeQuantity('BTC_IRT', 18_000_000_000, 2, live), (2 * 233000) / 18_000_000_000);
  // No live rate yet: the reference the notional was stated at.
  const ref = { usdt_rate_toman: 0, trade_amount_usdt: 2, trade_notional_toman: 460000 };
  assert.equal(tradeQuantity('ETH_IRT', 460000, 2, ref), 2 * 230000 / 460000);
  assert.equal(tradeQuantity('USDT_IRT', 0, 2, live), 0);
});

test('a refused manual order lists each venue the live plan left out, and why', async () => {
  const { orderSummary } = await import('../src/backoffice/services/manualOrders.js');
  const plan = JSON.stringify({ venues: [
    { provider: 'abanprime', excluded: 'could not read IRT balance: timed out after 3s' },
    { provider: 'wallex', excluded: '' },
  ] });
  const s = orderSummary({ id: 'x', status: 'refused', plan, error_message: 'nothing to place' });
  assert.deepEqual(s.venue_reasons, [{ provider: 'abanprime', reason: 'could not read IRT balance: timed out after 3s' }]);
  assert.ok(!('plan' in s));
  assert.ok(!('venue_reasons' in orderSummary({ id: 'y', status: 'filled', plan })));
});
