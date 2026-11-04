import assert from 'node:assert/strict';
import { test } from 'node:test';

import { analyzeRow, creditLookup, matchesReason, summarize, topupPlan, walletNeeds } from '../src/backoffice/services/missed.js';

const near = (actual, expected, msg) => assert.ok(Math.abs(actual - expected) < 1e-6 * Math.max(1, Math.abs(expected)), `${msg}: ${actual} != ${expected}`);

// Best-price size 0.7 * min(10, 20) = 7 USDT, netting 7 * (101000 * 0.999 - 100000 * 1.001) = 5593 Toman.
// The buy leg costs 100000 * 1.001 = 100100 Toman per USDT.
function row(overrides = {}) {
  return {
    id: 'p1',
    detected_at: new Date('2026-09-28T08:00:00Z'),
    symbol: 'USDT_IRT',
    buy_provider: 'nobitex',
    sell_provider: 'wallex',
    scored_buy_price: 100000,
    top_ask: 100000,
    top_ask_size: 10,
    top_bid: 101000,
    top_bid_size: 20,
    buy_fee_pct: 0.1,
    sell_fee_pct: 0.1,
    projected_fraction: 0.7,
    projected_amount: 5,
    placeable: true,
    buy_balance_max_amount: 100,
    sell_balance_max_amount: 100,
    config_max_amount: 2,
    outcome: 'executed',
    outcome_detail: '',
    simulated: false,
    execution_id: null,
    execution_status: null,
    execution_error: null,
    ...overrides,
  };
}

test('a profitable route with a short buy wallet is a buy-balance miss, sized in Toman', () => {
  const r = analyzeRow(row({ buy_balance_max_amount: 5 }));
  assert.deepEqual(r.reasons, ['buy_balance']);
  assert.equal(r.missed, true);
  assert.equal(r.buy.asset, 'IRT');
  near(r.buy.have, 5 * 100100, 'have');
  near(r.buy.need, 7 * 100100, 'need');
  near(r.buy.shortfall, 2 * 100100, 'shortfall');
  assert.equal(r.sell.short, false);
  near(r.net, 5593, 'net');
});

test('a sell wallet is measured in the base asset, one for one', () => {
  const r = analyzeRow(row({ sell_balance_max_amount: 3 }));
  assert.deepEqual(r.reasons, ['sell_balance']);
  assert.equal(r.sell.asset, 'USDT');
  near(r.sell.need, 7, 'need');
  near(r.sell.shortfall, 4, 'shortfall');
});

test('an unknown balance (-1) is never read as an empty wallet', () => {
  const r = analyzeRow(row({ buy_balance_max_amount: -1, sell_balance_max_amount: -1 }));
  assert.equal(r.buy.known, false);
  assert.equal(r.buy.short, false);
  assert.equal(r.missed, false);
});

test('a short wallet on a size that would have lost money misses nothing', () => {
  const r = analyzeRow(row({ top_bid: 100000, buy_balance_max_amount: 1 }));
  assert.ok(r.net < 0);
  assert.equal(r.missed, false);
});

test('a wallet-caused below-min-trade skip is a balance miss on the binding leg, not an error', () => {
  // Depth unknown, so only the bot's own trade size (2 USDT) can size the need.
  const r = analyzeRow(row({
    top_ask_size: 0,
    outcome: 'skipped_below_min_trade',
    outcome_detail: "the buy venue nobitex's IRT has nothing to fund this trade with",
    buy_balance_max_amount: 0.5,
    sell_balance_max_amount: 50,
  }));
  assert.equal(r.error, null);
  assert.equal(r.wallet_refusal, 'buy');
  assert.deepEqual(r.reasons, ['buy_balance']);
  near(r.buy.need, 2 * 100100, 'need');
  near(r.buy.shortfall, 1.5 * 100100, 'shortfall');
  assert.equal(r.sell.short, false);
  assert.ok(matchesReason(r, 'balance'));
  assert.ok(!matchesReason(r, 'error'));
});

test('a wallet refusal is sized at the best-price size when that is larger than the trade size', () => {
  const r = analyzeRow(row({ outcome: 'skipped_below_min_trade', sell_balance_max_amount: 1, buy_balance_max_amount: 40 }));
  assert.equal(r.wallet_refusal, 'sell');
  near(r.sell.need, 7, 'need');
});

test('a below-min-trade skip the bot could not size (no USDT price) stays an error', () => {
  const r = analyzeRow(row({ symbol: 'BTC_IRT', outcome: 'skipped_below_min_trade', config_max_amount: 0 }));
  assert.equal(r.wallet_refusal, null);
  assert.equal(r.error.kind, 'skipped_below_min_trade');
  assert.deepEqual(r.reasons, ['error']);
});

test('a failed execution is an error even though the route traded', () => {
  const r = analyzeRow(row({ execution_status: 'failed', execution_error: 'sell leg rejected' }));
  assert.deepEqual(r.error, { kind: 'execution_failed', message: 'sell leg rejected' });
  assert.deepEqual(r.reasons, ['error']);
});

test('creditLookup reads the lines the bot publishes', () => {
  const credit = creditLookup({ providers: [{ code: 'AbanPrime', credit: { IRT: '5000000000', USDT: 'unlimited' } }, { code: 'nobitex' }] });
  assert.equal(credit('abanprime', 'irt'), 5e9);
  assert.equal(credit('AbanPrime', 'USDT'), Infinity);
  assert.equal(credit('abanprime', 'BTC'), 0);
  assert.equal(credit('nobitex', 'IRT'), 0);
  assert.equal(creditLookup(null)('abanprime', 'IRT'), null);
});

test('a top-up counts the live credit line, since the caps it is measured against did', () => {
  const rows = [analyzeRow(row({ buy_balance_max_amount: 5 }))];
  const need = 7 * 100100;

  const [withCredit] = topupPlan(rows, 100, () => 300000, () => 400000);
  assert.equal(withCredit.topup_basis, 'live');
  assert.equal(withCredit.live_credit, 400000);
  near(withCredit.topup, need - 700000, 'topup with credit');

  const [unlimited] = topupPlan(rows, 100, () => 0, () => Infinity);
  assert.equal(unlimited.live_credit, 'unlimited');
  assert.equal(unlimited.topup, 0);

  // No bot config: the credit is unknown, so the live free balance alone would overstate it.
  const [noConfig] = topupPlan(rows, 100, () => 300000, () => null);
  assert.equal(noConfig.topup_basis, 'last_seen');
  near(noConfig.topup, need - 5 * 100100, 'topup against last seen');
});

test('a top-up at partial coverage funds that share of the misses', () => {
  const rows = [1, 2, 3, 4].map((cap, i) => analyzeRow(row({ id: `p${i}`, sell_balance_max_amount: cap, top_ask_size: 5 + i })));
  const [plan] = topupPlan(rows, 50, () => 0, () => 0);
  // Needs are 3.5, 4.2, 4.9, 5.6: half of them fit under 4.2.
  near(plan.required, 4.2, 'required');
  near(plan.required_all, 5.6, 'required_all');
  assert.equal(plan.covered_count, 2);
});

test('the volume share sizes both legs at one quantity: that share of the smaller best-price size', () => {
  // min(10, 20) = 10 matched; at 50% both legs trade 5 USDT.
  const r = analyzeRow(row({ buy_balance_max_amount: 4, sell_balance_max_amount: 4 }), { fraction: 0.5 });
  near(r.matched_qty, 10, 'matched');
  near(r.target_qty, 5, 'size');
  near(r.buy.need, 5 * 100100, 'buy leg needs the quote for 5');
  near(r.sell.need, 5, 'sell leg needs the same 5 in base');
  near(r.gross, 5 * 1000, 'gross');
  near(r.fees, 5 * (100000 * 0.001 + 101000 * 0.001), 'fees');
  near(r.net, 5 * 799, 'net');
  near(r.deployed, 5 * 100000, 'capital');
});

test('a wallet that covers a smaller share is not short at it', () => {
  const at70 = analyzeRow(row({ sell_balance_max_amount: 6 }));
  const at50 = analyzeRow(row({ sell_balance_max_amount: 6 }), { fraction: 0.5 });
  assert.equal(at70.missed, true);
  assert.equal(at50.missed, false);
});

test('summarize totals gain, fees, profit and capital over the profitable rows only', () => {
  const rows = [
    analyzeRow(row({ buy_balance_max_amount: 5 })),
    analyzeRow(row({ id: 'p2', top_bid: 100000, outcome: 'refused_implausible' })),
  ];
  const { summary } = summarize(rows);
  assert.equal(summary.count, 2);
  assert.equal(summary.profitable, 1);
  near(summary.missed_gross, 7000, 'gross');
  near(summary.missed_net, 5593, 'net');
  near(summary.missed_fees, 7000 - 5593, 'fees');
  near(summary.missed_deployed, 700000, 'capital');
});

test('wallet needs total each wallet once per side, in Toman and USDT', () => {
  // Two opportunities short on the same nobitex IRT wallet, one on a wallex BTC wallet.
  const rows = [
    analyzeRow(row({ buy_balance_max_amount: 5 })),
    analyzeRow(row({ id: 'p2', buy_balance_max_amount: 5 })),
    analyzeRow(row({ id: 'p3', symbol: 'BTC_IRT', top_ask: 5e9, top_bid: 5.1e9, top_ask_size: 0.01, top_bid_size: 0.01, scored_buy_price: 5e9, sell_balance_max_amount: 0.002 })),
  ];
  const needs = walletNeeds(topupPlan(rows, 100, () => null, () => null), 100000);

  assert.equal(needs.buy.short_wallets, 1, 'the IRT wallet is counted once, not per opportunity');
  near(needs.buy.topup_toman, 2 * 100100, 'buy');
  near(needs.buy.topup_usdt, 2 * 100100 / 100000, 'buy in USDT');
  // 0.007 BTC needed, 0.002 held: 0.005 BTC at the 5.1e9 bid it was short against.
  near(needs.sell.topup_toman, 0.005 * 5.1e9, 'sell');
  near(needs.sell.topup_usdt, 0.005 * 5.1e9 / 100000, 'sell in USDT');
  assert.equal(needs.sell.assets[0].asset, 'BTC');
  near(needs.sell.assets[0].topup, 0.005, 'sell coins');

  assert.equal(walletNeeds([], null).buy.topup_usdt, null, 'no rate, no USDT figure');
});

test('summarize totals quantity per pair only, never across base assets', () => {
  const rows = [
    analyzeRow(row({ buy_balance_max_amount: 5 })),
    analyzeRow(row({ id: 'p2', symbol: 'BTC_IRT', buy_balance_max_amount: 0.001 })),
  ];
  const { summary, pairs } = summarize(rows);
  assert.equal(summary.count, 2);
  assert.equal('missed_qty' in summary, false);
  assert.deepEqual(pairs.map((p) => p.missed_qty).sort(), [7, 7]);
});
