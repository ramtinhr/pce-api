-- One immutable signing intent per withdrawal. Never delete an uncertain payout.
CREATE TABLE public.marketbot_crypto_payouts (
  withdrawal_id uuid PRIMARY KEY REFERENCES public.marketbot_crypto_withdrawals(id),
  intent jsonb NOT NULL,
  settlement_key uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','prepared','broadcast','confirmed','attention')),
  tx_id text,
  attempts integer NOT NULL DEFAULT 0,
  lease_token uuid,
  lease_until timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK(state NOT IN ('prepared','broadcast','confirmed') OR tx_id IS NOT NULL)
);
CREATE INDEX marketbot_crypto_payouts_due ON public.marketbot_crypto_payouts(next_attempt_at)
  WHERE state IN ('queued','prepared','broadcast');
CREATE UNIQUE INDEX marketbot_crypto_payouts_transaction ON public.marketbot_crypto_payouts((intent->>'network'),tx_id)
  WHERE tx_id IS NOT NULL;

CREATE FUNCTION public.marketbot_crypto_payout_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.withdrawal_id IS DISTINCT FROM OLD.withdrawal_id OR NEW.intent IS DISTINCT FROM OLD.intent OR
    NEW.settlement_key IS DISTINCT FROM OLD.settlement_key OR
    (OLD.tx_id IS NOT NULL AND NEW.tx_id IS DISTINCT FROM OLD.tx_id) THEN
    RAISE EXCEPTION 'payout intent and assigned transaction are immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER marketbot_crypto_payout_identity BEFORE UPDATE ON public.marketbot_crypto_payouts
  FOR EACH ROW EXECUTE FUNCTION public.marketbot_crypto_payout_identity();
