CREATE TABLE public.marketbot_secured_credit_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES exchange.users(id),
  credit_asset text NOT NULL CHECK (credit_asset ~ '^[A-Z0-9]{2,15}$'),
  requested_credit numeric(36,8) NOT NULL CHECK (requested_credit > 0),
  collateral_asset text NOT NULL CHECK (collateral_asset ~ '^[A-Z0-9]{2,15}$'),
  proposed_collateral numeric(36,8) NOT NULL CHECK (proposed_collateral > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz,
  CHECK (cancelled_at IS NULL OR cancelled_at >= created_at)
);

CREATE UNIQUE INDEX marketbot_secured_credit_one_pending
  ON public.marketbot_secured_credit_requests(user_id) WHERE cancelled_at IS NULL;
CREATE INDEX marketbot_secured_credit_user_history
  ON public.marketbot_secured_credit_requests(user_id, created_at DESC, id);
CREATE INDEX marketbot_secured_credit_queue
  ON public.marketbot_secured_credit_requests(created_at DESC, id) WHERE cancelled_at IS NULL;
