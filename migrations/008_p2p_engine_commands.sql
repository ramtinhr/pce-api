-- Durable P2P allocation commands. The engine is the consumer; callers never
-- allocate locally. The shared advisory lock also protects legacy receipt,
-- cancellation and expiry operations during a rolling deployment.
CREATE TABLE IF NOT EXISTS public.marketbot_p2p_commands (
  id uuid PRIMARY KEY,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  payer_id uuid NOT NULL REFERENCES exchange.users(id),
  amount numeric NOT NULL CHECK (amount > 0 AND amount=trunc(amount) AND amount<1000000000000000),
  offer_id uuid,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','completed','failed')),
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deadline timestamptz NOT NULL DEFAULT (clock_timestamp()+interval '10 seconds'),
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS marketbot_p2p_commands_pending ON public.marketbot_p2p_commands(seq) WHERE status='pending';

