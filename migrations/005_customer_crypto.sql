CREATE TABLE public.marketbot_crypto_deposits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES exchange.users(id),
  asset text NOT NULL, network text NOT NULL, tx_id text NOT NULL,
  wallet_id text NOT NULL, address text NOT NULL,
  amount numeric(36,18) NOT NULL CHECK(amount > 0),
  evidence jsonb NOT NULL,
  status text NOT NULL DEFAULT 'credited' CHECK(status='credited'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(user_id,network,asset,tx_id)
);
CREATE TABLE public.marketbot_crypto_withdrawals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES exchange.users(id),
  asset text NOT NULL, network text NOT NULL,
  amount numeric(36,18) NOT NULL CHECK(amount > 0),
  destination text NOT NULL, destination_tag text,
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','paid','rejected','cancelled')),
  payout_tx_id text, payout_evidence jsonb,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK((status='paid' AND payout_tx_id IS NOT NULL AND payout_evidence IS NOT NULL) OR
    (status<>'paid' AND payout_tx_id IS NULL AND payout_evidence IS NULL))
);
CREATE INDEX marketbot_crypto_deposits_user ON public.marketbot_crypto_deposits(user_id,created_at DESC,id);
CREATE INDEX marketbot_crypto_withdrawals_user ON public.marketbot_crypto_withdrawals(user_id,created_at DESC,id);
CREATE INDEX marketbot_crypto_withdrawals_queue ON public.marketbot_crypto_withdrawals(status,created_at,id);
-- An output/log can fund only one operation, even with different request keys/users/assets.
CREATE TABLE public.marketbot_crypto_transfers (
  network text NOT NULL, tx_id text NOT NULL, transfer_index text NOT NULL,
  deposit_id uuid REFERENCES public.marketbot_crypto_deposits(id),
  withdrawal_id uuid REFERENCES public.marketbot_crypto_withdrawals(id),
  PRIMARY KEY(network,tx_id,transfer_index),
  CHECK((deposit_id IS NULL) <> (withdrawal_id IS NULL))
);
CREATE TABLE public.marketbot_crypto_reviews (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  withdrawal_id uuid NOT NULL REFERENCES public.marketbot_crypto_withdrawals(id),
  actor text NOT NULL, action text NOT NULL, reason text NOT NULL,
  before_record jsonb NOT NULL, after_record jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.marketbot_crypto_limits (
  user_id uuid PRIMARY KEY REFERENCES exchange.users(id),
  window_at timestamptz NOT NULL DEFAULT now(), attempts integer NOT NULL DEFAULT 1
);
ALTER TABLE public.marketbot_wallet_reservations DROP CONSTRAINT marketbot_wallet_reservations_purpose_check;
ALTER TABLE public.marketbot_wallet_reservations ADD CONSTRAINT marketbot_wallet_reservations_purpose_check
  CHECK(purpose IN ('withdrawal','admin_hold','crypto_withdrawal'));

CREATE OR REPLACE FUNCTION public.marketbot_reservation_entry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  reservation public.marketbot_wallet_reservations%ROWTYPE;
  reservation_key uuid;
  reserve_purpose text;
  reserve_reference text;
  delta numeric;
BEGIN
  IF NEW.frozen_delta = 0 THEN RETURN NEW; END IF;
  IF NEW.details->>'reservation_id' IS NOT NULL THEN
    reservation_key := (NEW.details->>'reservation_id')::uuid;
    reserve_purpose := 'admin_hold';
    reserve_reference := NEW.idempotency_key;
  ELSIF NEW.reference_type = 'crypto_withdrawal' AND NEW.reference_id IS NOT NULL THEN
    reserve_purpose := 'crypto_withdrawal';
    reserve_reference := NEW.reference_id;
  ELSIF NEW.reference_type = 'withdrawal' AND NEW.reference_id IS NOT NULL THEN
    reserve_purpose := 'withdrawal';
    reserve_reference := NEW.reference_id;
  ELSE
    RETURN NEW; -- Non-custody legacy order holds remain covered by their own modules.
  END IF;

  -- Writers acquire the wallet row before inserting its ledger entry.
  PERFORM 1 FROM exchange.wallets WHERE id=NEW.wallet_id FOR UPDATE;
  IF NEW.frozen_delta > 0 THEN
    INSERT INTO public.marketbot_wallet_reservations(id,wallet_id,purpose,reference_id,amount,remaining_amount,created_by)
      VALUES(coalesce(reservation_key,gen_random_uuid()),NEW.wallet_id,reserve_purpose,reserve_reference,
        NEW.frozen_delta,NEW.frozen_delta,NEW.actor)
      ON CONFLICT(wallet_id,purpose,reference_id) DO UPDATE SET
        amount=marketbot_wallet_reservations.amount+EXCLUDED.amount,
        remaining_amount=marketbot_wallet_reservations.remaining_amount+EXCLUDED.amount,updated_at=now();
  ELSE
    SELECT * INTO reservation FROM public.marketbot_wallet_reservations r
      WHERE r.wallet_id=NEW.wallet_id AND r.purpose=reserve_purpose
        AND ((reservation_key IS NOT NULL AND r.id=reservation_key) OR
          (reservation_key IS NULL AND r.reference_id=reserve_reference)) FOR UPDATE;
    delta := -NEW.frozen_delta;
    IF NOT FOUND OR reservation.remaining_amount < delta THEN
      RAISE EXCEPTION USING ERRCODE='23514',CONSTRAINT='marketbot_reservation_remaining',
        MESSAGE='reservation missing or insufficient reserved funds';
    END IF;
    UPDATE public.marketbot_wallet_reservations SET remaining_amount=remaining_amount-delta,
      released_amount=released_amount+CASE WHEN NEW.kind='unfreeze' THEN delta ELSE 0 END,
      consumed_amount=consumed_amount+CASE WHEN NEW.kind='unfreeze' THEN 0 ELSE delta END,
      updated_at=now() WHERE id=reservation.id;
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.marketbot_crypto_reservation_state() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE request_id uuid; request public.marketbot_crypto_withdrawals%ROWTYPE; hold public.marketbot_wallet_reservations%ROWTYPE;
BEGIN
  IF TG_TABLE_NAME='marketbot_crypto_withdrawals' THEN request_id := NEW.id;
  ELSIF NEW.purpose='crypto_withdrawal' THEN request_id := NEW.reference_id::uuid;
  ELSE RETURN NULL; END IF;
  SELECT * INTO request FROM public.marketbot_crypto_withdrawals WHERE id=request_id;
  SELECT r.* INTO hold FROM public.marketbot_wallet_reservations r JOIN exchange.wallets w ON w.id=r.wallet_id
    WHERE r.purpose='crypto_withdrawal' AND r.reference_id=request_id::text AND w.user_id=request.user_id AND w.asset=request.asset;
  IF request.id IS NULL OR hold.id IS NULL OR
    hold.remaining_amount <> (CASE WHEN request.status IN ('pending','processing') THEN request.amount ELSE 0 END) THEN
    RAISE EXCEPTION USING ERRCODE='23514',CONSTRAINT='marketbot_crypto_reservation_state',MESSAGE='crypto withdrawal and reservation are inconsistent';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER marketbot_crypto_withdrawal_state AFTER INSERT OR UPDATE ON public.marketbot_crypto_withdrawals
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.marketbot_crypto_reservation_state();
CREATE CONSTRAINT TRIGGER marketbot_crypto_hold_state AFTER INSERT OR UPDATE ON public.marketbot_wallet_reservations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.marketbot_crypto_reservation_state();
