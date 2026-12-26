CREATE TABLE public.marketbot_fee_groups (
  code text PRIMARY KEY CHECK (code ~ '^[a-z0-9][a-z0-9_-]{0,39}$'),
  maker_fee_bps integer NOT NULL CHECK (maker_fee_bps BETWEEN 0 AND 10000),
  taker_fee_bps integer NOT NULL CHECK (taker_fee_bps BETWEEN 0 AND 10000)
);
INSERT INTO public.marketbot_fee_groups VALUES ('standard', 0, 0);

ALTER TABLE exchange.users ADD COLUMN fee_group_code text
  REFERENCES public.marketbot_fee_groups(code);
ALTER TABLE public.marketbot_referral_codes ADD COLUMN fee_discount_bps integer
  NOT NULL DEFAULT 0 CHECK (fee_discount_bps BETWEEN 0 AND 10000);

CREATE VIEW public.marketbot_user_trading_fees AS
SELECT u.id AS user_id, g.code AS fee_group_code,
       g.maker_fee_bps, g.taker_fee_bps,
       COALESCE(r.fee_discount_bps, 0) AS fee_discount_bps,
       g.maker_fee_bps * (10000 - COALESCE(r.fee_discount_bps, 0)) / 10000.0 AS effective_maker_fee_bps,
       g.taker_fee_bps * (10000 - COALESCE(r.fee_discount_bps, 0)) / 10000.0 AS effective_taker_fee_bps
FROM exchange.users u
JOIN public.marketbot_fee_groups g ON g.code = COALESCE(u.fee_group_code, 'standard')
LEFT JOIN public.marketbot_referral_codes r ON r.id = u.referred_by_code_id AND r.owner_id <> u.id;

-- Both writers insert a fill and credit its proceeds in the same transaction.
-- Defer collection until proceeds exist, so no additional order hold is needed.
CREATE FUNCTION public.marketbot_collect_trading_fee() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  charge record;
  wallet record;
  ledger_reference text;
BEGIN
  ledger_reference := CASE WHEN TG_TABLE_SCHEMA = 'exchange' THEN 'trade_fee' ELSE 'auction_trade_fee' END;
  FOR charge IN
    SELECT p.user_id, p.asset, p.side, f.fee_group_code, f.fee_discount_bps,
           rates.bps, trunc(p.proceeds * rates.bps / 10000, 18) AS amount
    FROM (VALUES
      (NEW.buy_user_id, split_part(NEW.symbol, '_', 1), 'buy', NEW.quantity),
      (NEW.sell_user_id, split_part(NEW.symbol, '_', 2), 'sell', trunc(NEW.price * NEW.quantity, 18))
    ) AS p(user_id, asset, side, proceeds)
    JOIN public.marketbot_user_trading_fees f USING (user_id)
    CROSS JOIN LATERAL (
      SELECT CASE WHEN p.side = NEW.taker_side THEN f.effective_taker_fee_bps
                  ELSE f.effective_maker_fee_bps END AS bps
    ) rates
    WHERE rates.bps > 0
    ORDER BY p.user_id, p.asset
  LOOP
    IF charge.amount = 0 THEN
      CONTINUE;
    END IF;
    UPDATE exchange.wallets
       SET available = available - charge.amount, updated_at = now()
     WHERE user_id = charge.user_id AND asset = charge.asset
     RETURNING id, available, frozen, locked INTO STRICT wallet;
    INSERT INTO exchange.wallet_entries
      (wallet_id, user_id, asset, kind, amount, available_delta, frozen_delta, locked_delta,
       available_after, frozen_after, locked_after, reference_type, reference_id, reason, actor, details)
    VALUES
      (wallet.id, charge.user_id, charge.asset, 'debit', charge.amount, -charge.amount, 0, 0,
       wallet.available, wallet.frozen, wallet.locked, ledger_reference, NEW.id::text, 'Trading fee on ' || NEW.symbol,
       'trading-fees', jsonb_build_object('side', charge.side, 'fee_group_code', charge.fee_group_code,
         'fee_discount_bps', charge.fee_discount_bps, 'effective_fee_bps', charge.bps));
  END LOOP;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.marketbot_collect_trading_fee() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER marketbot_exchange_trading_fee
AFTER INSERT ON exchange.trades DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION public.marketbot_collect_trading_fee();

CREATE CONSTRAINT TRIGGER marketbot_auction_trading_fee
AFTER INSERT ON public.miniapp_auction_trades DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION public.marketbot_collect_trading_fee();
