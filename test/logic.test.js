import assert from 'node:assert/strict';
import { test } from 'node:test';

import { findArbitrageOpportunities } from '../src/lib/arbitrage.js';
import { BotClient } from '../src/lib/bot.js';
import { csvField, goFloat, goTimestampInOwnZone, parseGoBool, parseIntParam } from '../src/lib/format.js';
import { isStale } from '../src/lib/prices.js';
import { bestPrice } from '../src/lib/projection.js';
import { statusFor } from '../src/lib/reconciliation.js';
import { dailyProfitFromRows, trackedAssets, verifiedTradesFromRows } from '../src/lib/snapshots.js';
import { bucketWidthSeconds } from '../src/lib/tickerHistory.js';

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
