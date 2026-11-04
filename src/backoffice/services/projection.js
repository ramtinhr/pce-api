// What an opportunity was worth at the best prices alone - computed on read,
// never stored. A port of models.OpportunityProjection.bestPrice; the SQL in
// routes/opportunities.js totals the same figures and must change with it.

const DEFAULT_PROJECTED_FRACTION = 0.7;

export function bestPrice(p) {
  const out = {
    known: false,
    matched_qty: 0,
    amount: 0,
    gross: 0,
    buy_fee: 0,
    sell_fee: 0,
    net: 0,
    net_pct: 0,
    deployed: 0,
    placeable: 'unknown',
  };
  // A zero top-level size is "depth unknown", never zero depth.
  if (!(p.top_ask > 0 && p.top_bid > 0 && p.top_ask_size > 0 && p.top_bid_size > 0)) return out;

  out.known = true;
  out.matched_qty = Math.min(p.top_ask_size, p.top_bid_size);

  let fraction = p.projected_fraction;
  if (!(fraction > 0 && fraction <= 1)) fraction = DEFAULT_PROJECTED_FRACTION;
  out.amount = out.matched_qty * fraction;

  out.gross = out.amount * (p.top_bid - p.top_ask);
  out.buy_fee = (out.amount * p.top_ask * p.buy_fee_pct) / 100;
  out.sell_fee = (out.amount * p.top_bid * p.sell_fee_pct) / 100;
  out.net = out.gross - out.buy_fee - out.sell_fee;
  out.deployed = out.amount * p.top_ask;
  if (out.deployed > 0) out.net_pct = (out.net / out.deployed) * 100;
  out.placeable = bestPricePlaceable(p, out.amount);
  return out;
}

// The minimums are not on the row, but placeable records whether
// projected_amount cleared them, and that check is monotonic in size.
function bestPricePlaceable(p, amount) {
  if (amount <= 0 || !(p.projected_amount > 0)) return 'unknown';
  if (p.placeable && amount >= p.projected_amount) return 'yes';
  if (!p.placeable && amount <= p.projected_amount) return 'no';
  return 'unknown';
}
