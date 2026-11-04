-- Customer identity is separate from backoffice identities and sessions.
-- Existing exchange users are linked by verified phone, preserving their wallets.
CREATE TABLE IF NOT EXISTS public.marketbot_customer_challenges (
 id uuid PRIMARY KEY, phone text NOT NULL, ip text NOT NULL,
 code_hash text NOT NULL, attempts integer NOT NULL DEFAULT 0,
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
 consumed_at timestamptz
);
CREATE INDEX IF NOT EXISTS marketbot_customer_challenges_phone ON public.marketbot_customer_challenges(phone,created_at DESC);
CREATE INDEX IF NOT EXISTS marketbot_customer_challenges_ip ON public.marketbot_customer_challenges(ip,created_at DESC);
CREATE TABLE IF NOT EXISTS public.marketbot_customer_sessions (
 token_hash text PRIMARY KEY, phone text NOT NULL, user_id uuid NOT NULL REFERENCES exchange.users(id),
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS marketbot_customer_sessions_user ON public.marketbot_customer_sessions(user_id);
