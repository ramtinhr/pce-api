ALTER TABLE public.marketbot_wallet_reservations
  DROP CONSTRAINT marketbot_wallet_reservations_purpose_check,
  ADD CONSTRAINT marketbot_wallet_reservations_purpose_check
    CHECK (purpose IN ('withdrawal','admin_hold','crypto_withdrawal','credit_collateral'));

CREATE TABLE public.marketbot_secured_credit_positions (
  request_id uuid PRIMARY KEY REFERENCES public.marketbot_secured_credit_requests(id),
  reservation_id uuid NOT NULL UNIQUE REFERENCES public.marketbot_wallet_reservations(id),
  opened_by text NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_by text,
  closed_at timestamptz,
  CHECK ((closed_at IS NULL) = (closed_by IS NULL))
);

ALTER TABLE public.marketbot_secured_credit_requests ADD COLUMN closed_at timestamptz;
DROP INDEX public.marketbot_secured_credit_one_pending;
CREATE UNIQUE INDEX marketbot_secured_credit_one_active
  ON public.marketbot_secured_credit_requests(user_id) WHERE cancelled_at IS NULL AND closed_at IS NULL;
