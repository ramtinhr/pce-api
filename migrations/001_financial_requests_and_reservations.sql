CREATE TABLE public.marketbot_financial_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 8 AND 128),
  operation text NOT NULL,
  payload_hash text NOT NULL,
  status text NOT NULL DEFAULT 'prepared' CHECK (status IN ('prepared','dispatching','unknown','completed')),
  command_id uuid UNIQUE,
  order_id uuid UNIQUE,
  response_status integer CHECK (response_status BETWEEN 200 AND 599),
  response_body jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((response_status IS NULL) = (response_body IS NULL)),
  CHECK ((status = 'completed') = (response_status IS NOT NULL))
);
CREATE INDEX marketbot_financial_requests_pending_idx ON public.marketbot_financial_requests(updated_at)
  WHERE status <> 'completed';

CREATE TABLE public.marketbot_wallet_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_id uuid NOT NULL REFERENCES exchange.wallets(id),
  purpose text NOT NULL CHECK (purpose IN ('withdrawal','admin_hold')),
  reference_id text NOT NULL CHECK (length(reference_id) BETWEEN 1 AND 128),
  amount numeric(36,18) NOT NULL CHECK (amount > 0),
  remaining_amount numeric(36,18) NOT NULL CHECK (remaining_amount >= 0),
  consumed_amount numeric(36,18) NOT NULL DEFAULT 0 CHECK (consumed_amount >= 0),
  released_amount numeric(36,18) NOT NULL DEFAULT 0 CHECK (released_amount >= 0),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(wallet_id, purpose, reference_id),
  CHECK (amount = remaining_amount + consumed_amount + released_amount)
);

-- Serialize adoption with every writer, including the independently deployed Mini App.
LOCK TABLE exchange.wallets, exchange.wallet_entries IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF to_regclass('public.miniapp_withdrawals') IS NOT NULL THEN
    -- Do not guess the ownership of legacy frozen balances from their total.
    IF EXISTS (
      SELECT 1 FROM public.miniapp_withdrawals d
      LEFT JOIN exchange.wallets w ON w.user_id=d.exchange_user_id AND w.asset=d.asset
      WHERE d.status IN ('pending','processing') AND
        (w.id IS NULL OR d.amount <> coalesce((SELECT sum(e.frozen_delta) FROM exchange.wallet_entries e
          WHERE e.wallet_id=w.id AND e.reference_type='withdrawal' AND e.reference_id=d.id::text),0))
    ) THEN
      RAISE EXCEPTION 'active withdrawals do not reconcile to their ledger reservations; review legacy data before migration';
    END IF;
    INSERT INTO public.marketbot_wallet_reservations(wallet_id,purpose,reference_id,amount,remaining_amount,created_by)
      SELECT w.id,'withdrawal',d.id::text,d.amount,d.amount,'migration:001'
      FROM public.miniapp_withdrawals d JOIN exchange.wallets w ON w.user_id=d.exchange_user_id AND w.asset=d.asset
      WHERE d.status IN ('pending','processing');
  END IF;
  IF EXISTS (SELECT 1 FROM exchange.wallets w WHERE w.frozen <
    (SELECT coalesce(sum(r.remaining_amount),0) FROM public.marketbot_wallet_reservations r WHERE r.wallet_id=w.id)) THEN
    RAISE EXCEPTION 'withdrawal reservations exceed frozen funds; review legacy data before migration';
  END IF;
END $$;

-- Every writer already inserts a ledger row in its balance transaction. Capture
-- withdrawal ownership here so Mini App creation/cancellation needs no new API.
CREATE FUNCTION public.marketbot_reservation_entry() RETURNS trigger LANGUAGE plpgsql AS $$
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
CREATE TRIGGER marketbot_reservation_entry AFTER INSERT ON exchange.wallet_entries
  FOR EACH ROW EXECUTE FUNCTION public.marketbot_reservation_entry();

CREATE FUNCTION public.marketbot_reservation_coverage() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE wallet_key uuid; funds numeric; reserved numeric;
BEGIN
  IF TG_TABLE_NAME='wallets' THEN wallet_key := NEW.id;
  ELSE wallet_key := NEW.wallet_id; END IF;
  SELECT frozen INTO funds FROM exchange.wallets WHERE id=wallet_key;
  SELECT coalesce(sum(remaining_amount),0) INTO reserved
    FROM public.marketbot_wallet_reservations WHERE wallet_id=wallet_key;
  IF funds < reserved THEN
    RAISE EXCEPTION USING ERRCODE='23514',CONSTRAINT='marketbot_reservation_coverage',
      MESSAGE='frozen funds cannot be spent or released while reserved for another operation';
  END IF;
  IF to_regclass('public.miniapp_withdrawals') IS NOT NULL THEN
    IF EXISTS (
    SELECT 1 FROM public.marketbot_wallet_reservations r
    JOIN exchange.wallets w ON w.id=r.wallet_id
    LEFT JOIN public.miniapp_withdrawals d ON d.id=CASE
      WHEN r.reference_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      THEN r.reference_id::uuid END
    WHERE r.wallet_id=wallet_key AND r.purpose='withdrawal' AND
      (d.id IS NULL OR d.exchange_user_id<>w.user_id OR d.asset<>w.asset OR
       CASE WHEN d.status IN ('pending','processing') THEN r.remaining_amount<>d.amount ELSE r.remaining_amount<>0 END)
  ) THEN
    RAISE EXCEPTION USING ERRCODE='23514',CONSTRAINT='marketbot_withdrawal_reservation_state',
      MESSAGE='withdrawal state and its reservation must change together';
    END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER marketbot_wallet_reservation_coverage AFTER INSERT OR UPDATE ON exchange.wallets
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.marketbot_reservation_coverage();
CREATE CONSTRAINT TRIGGER marketbot_reservation_coverage AFTER INSERT OR UPDATE ON public.marketbot_wallet_reservations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.marketbot_reservation_coverage();
