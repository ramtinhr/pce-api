CREATE TABLE public.marketbot_payments (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES exchange.users(id),
  provider text NOT NULL,
  amount numeric(15,0) NOT NULL CHECK (amount > 0),
  request_key text NOT NULL,
  provider_ref text,
  checkout_url text,
  return_url text NOT NULL,
  status text NOT NULL DEFAULT 'creating' CHECK (status IN ('creating','pending','verified','paid','failed','cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(user_id, request_key),
  UNIQUE(provider, provider_ref)
);
CREATE INDEX marketbot_payments_user_history ON public.marketbot_payments(user_id, created_at DESC);
