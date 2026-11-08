-- Shared P2P schema; compatible with the Mini App startup migration.

-- The rial board: peer offers to have or want Toman, each with a receive
-- method (wallet / p2p / bank rail). Wallet "have" offers freeze IRT; bank and
-- p2p matches only record a trade for offline settlement.
CREATE TABLE IF NOT EXISTS miniapp_rial_offers (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seq              BIGSERIAL,
  exchange_user_id UUID NOT NULL,
  side             TEXT NOT NULL CHECK (side IN ('have', 'want')),
  amount           NUMERIC(36,18) NOT NULL CHECK (amount > 0),
  filled_amount    NUMERIC(36,18) NOT NULL DEFAULT 0 CHECK (filled_amount >= 0),
  held             NUMERIC(36,18) NOT NULL DEFAULT 0 CHECK (held >= 0),
  method           TEXT NOT NULL CHECK (method IN ('wallet', 'p2p', 'paya', 'satna')),
  destination      TEXT,
  description      TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 120),
  status           TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'partial', 'filled', 'cancelled')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS miniapp_rial_offers_open_idx ON miniapp_rial_offers (method, side, seq DESC)
  WHERE status IN ('open', 'partial');
CREATE INDEX IF NOT EXISTS miniapp_rial_offers_user_idx ON miniapp_rial_offers (exchange_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS miniapp_rial_trades (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seq             BIGSERIAL,
  amount          NUMERIC(36,18) NOT NULL CHECK (amount > 0),
  method          TEXT NOT NULL CHECK (method IN ('wallet', 'p2p', 'paya', 'satna')),
  status          TEXT NOT NULL CHECK (status IN ('matched', 'settled')),
  taker_side      TEXT NOT NULL CHECK (taker_side IN ('have', 'want')),
  have_offer_id   UUID NOT NULL,
  want_offer_id   UUID NOT NULL,
  have_user_id    UUID NOT NULL,
  want_user_id    UUID NOT NULL,
  destination     TEXT,
  executed_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS miniapp_rial_trades_seq_idx ON miniapp_rial_trades (seq DESC);
CREATE INDEX IF NOT EXISTS miniapp_rial_trades_have_idx ON miniapp_rial_trades (have_user_id, seq DESC);
CREATE INDEX IF NOT EXISTS miniapp_rial_trades_want_idx ON miniapp_rial_trades (want_user_id, seq DESC);
-- Dropped "mellat" from the method list; tighten checks if the tables already existed with it.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'miniapp_rial_offers') THEN
    ALTER TABLE miniapp_rial_offers DROP CONSTRAINT IF EXISTS miniapp_rial_offers_method_check;
    ALTER TABLE miniapp_rial_offers ADD CONSTRAINT miniapp_rial_offers_method_check
      CHECK (method IN ('wallet', 'p2p', 'paya', 'satna'));
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'miniapp_rial_trades') THEN
    ALTER TABLE miniapp_rial_trades DROP CONSTRAINT IF EXISTS miniapp_rial_trades_method_check;
    ALTER TABLE miniapp_rial_trades ADD CONSTRAINT miniapp_rial_trades_method_check
      CHECK (method IN ('wallet', 'p2p', 'paya', 'satna'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS miniapp_p2p_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  offer_id UUID NOT NULL REFERENCES miniapp_rial_offers(id),
  payer_id UUID NOT NULL,
  receiver_id UUID NOT NULL,
  amount NUMERIC(36,18) NOT NULL CHECK (amount > 0),
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN
    ('reserved','expired','awaiting_confirmation','admin_review','settled','rejected')),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (clock_timestamp() + interval '2 minutes'),
  receipt TEXT,
  receipt_reference TEXT,
  confirmation_due_at TIMESTAMPTZ,
  reviewed_by TEXT,
  review_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (payer_id <> receiver_id)
);
CREATE INDEX IF NOT EXISTS miniapp_p2p_pending_idx ON miniapp_p2p_payments(status, expires_at);
CREATE INDEX IF NOT EXISTS miniapp_p2p_payer_idx ON miniapp_p2p_payments(payer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS miniapp_p2p_receiver_idx ON miniapp_p2p_payments(receiver_id, created_at DESC);

-- Shared by the customer app and the authenticated backoffice. The caller
-- authorizes the actor; this function serializes and audits money movement.
CREATE OR REPLACE FUNCTION miniapp_p2p_resolve(payment_id UUID, decision TEXT, actor_name TEXT, reason_text TEXT)
RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE p miniapp_p2p_payments%ROWTYPE; w RECORD; recipient RECORD;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('miniapp_rial'));
  SELECT * INTO p FROM miniapp_p2p_payments WHERE id=payment_id FOR UPDATE;
  IF NOT FOUND OR p.status NOT IN ('awaiting_confirmation','admin_review') THEN
    RAISE EXCEPTION 'payment no longer eligible for review';
  END IF;
  IF decision NOT IN ('settled','rejected') THEN RAISE EXCEPTION 'invalid decision'; END IF;
  -- Stable wallet locking order avoids reciprocal payment deadlocks.
  PERFORM 1 FROM exchange.users WHERE id IN (p.receiver_id,p.payer_id) ORDER BY id FOR SHARE;
  IF EXISTS (SELECT 1 FROM exchange.users WHERE id IN (p.receiver_id,p.payer_id) AND status='closed') THEN
    RAISE EXCEPTION 'exchange account is closed';
  END IF;
  IF decision='settled' THEN
    INSERT INTO exchange.wallets(user_id,asset) VALUES(p.payer_id,'IRT') ON CONFLICT(user_id,asset) DO NOTHING;
  END IF;
  PERFORM 1 FROM exchange.wallets WHERE asset='IRT' AND user_id IN(p.receiver_id,p.payer_id) ORDER BY user_id FOR UPDATE;
  UPDATE exchange.wallets SET frozen=frozen-p.amount,
    available=available+CASE WHEN decision='rejected' THEN p.amount ELSE 0 END, updated_at=now()
    WHERE user_id=p.receiver_id AND asset='IRT' AND status<>'closed' AND frozen>=p.amount RETURNING * INTO w;
  IF NOT FOUND THEN RAISE EXCEPTION 'insufficient frozen balance'; END IF;
  INSERT INTO exchange.wallet_entries(wallet_id,user_id,asset,kind,amount,available_delta,frozen_delta,locked_delta,
    available_after,frozen_after,locked_after,reference_type,reference_id,reason,actor)
  VALUES(w.id,p.receiver_id,'IRT',CASE WHEN decision='settled' THEN 'trade' ELSE 'unfreeze' END,p.amount,
    CASE WHEN decision='rejected' THEN p.amount ELSE 0 END,-p.amount,0,w.available,w.frozen,w.locked,
    'p2p_payment',p.id,reason_text,actor_name);
  IF decision='settled' THEN
    UPDATE exchange.wallets SET available=available+p.amount,updated_at=now()
      WHERE user_id=p.payer_id AND asset='IRT' AND status<>'closed' RETURNING * INTO recipient;
    IF NOT FOUND THEN RAISE EXCEPTION 'recipient wallet closed'; END IF;
    INSERT INTO exchange.wallet_entries(wallet_id,user_id,asset,kind,amount,available_delta,frozen_delta,locked_delta,
      available_after,frozen_after,locked_after,reference_type,reference_id,reason,actor)
    VALUES(recipient.id,p.payer_id,'IRT','trade',p.amount,p.amount,0,0,recipient.available,recipient.frozen,recipient.locked,
      'p2p_payment',p.id,reason_text,actor_name);
  END IF;
  UPDATE miniapp_rial_offers SET held=held-p.amount,updated_at=now() WHERE id=p.offer_id AND held>=p.amount;
  IF NOT FOUND THEN RAISE EXCEPTION 'offer hold inconsistent'; END IF;
  UPDATE miniapp_p2p_payments SET status=decision,reviewed_by=actor_name,review_reason=reason_text,updated_at=now() WHERE id=p.id;
END $$;
