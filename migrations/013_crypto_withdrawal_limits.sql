-- Historical valuations cannot be guessed. The application blocks additional
-- withdrawals while relevant unvalued history remains pending or in its window.
ALTER TABLE public.marketbot_crypto_withdrawals
  ADD COLUMN limit_usdt_value numeric(38,18),
  ADD COLUMN limit_price_usdt numeric(60,18),
  ADD COLUMN limit_price_source jsonb,
  ADD CONSTRAINT crypto_withdrawal_usdt_limit CHECK (
    (limit_usdt_value IS NULL AND limit_price_usdt IS NULL AND limit_price_source IS NULL)
    OR (limit_usdt_value IS NOT NULL AND limit_price_usdt IS NOT NULL AND limit_price_source IS NOT NULL
      AND limit_usdt_value>0 AND limit_usdt_value<=200 AND limit_price_usdt>0)
  );
CREATE FUNCTION public.marketbot_crypto_limit_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.asset IS DISTINCT FROM OLD.asset
     OR NEW.network IS DISTINCT FROM OLD.network OR NEW.amount IS DISTINCT FROM OLD.amount
     OR NEW.limit_usdt_value IS DISTINCT FROM OLD.limit_usdt_value
     OR NEW.limit_price_usdt IS DISTINCT FROM OLD.limit_price_usdt
     OR NEW.limit_price_source IS DISTINCT FROM OLD.limit_price_source THEN
    RAISE EXCEPTION 'Withdrawal identity and limit valuation are immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER crypto_withdrawal_limit_immutable BEFORE UPDATE
  ON public.marketbot_crypto_withdrawals FOR EACH ROW
  EXECUTE FUNCTION public.marketbot_crypto_limit_immutable();
