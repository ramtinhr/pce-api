-- Preserve the independently deployed Mini App's shared review contract.
CREATE TABLE IF NOT EXISTS public.miniapp_withdrawals (
 id uuid PRIMARY KEY, user_id bigint, exchange_user_id uuid NOT NULL REFERENCES exchange.users(id),
 asset text NOT NULL, amount numeric(36,18) NOT NULL CHECK(amount > 0),
 network text, destination text NOT NULL, beneficiary_name text,
 bank_account_id uuid, recipient_type text,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','paid','rejected','cancelled')),
 note text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
-- Web customers have exchange identities, without Telegram Mini App identities.
ALTER TABLE public.miniapp_withdrawals ADD COLUMN IF NOT EXISTS user_id bigint;
ALTER TABLE public.miniapp_withdrawals ALTER COLUMN user_id DROP NOT NULL;
CREATE INDEX IF NOT EXISTS miniapp_withdrawals_customer ON public.miniapp_withdrawals(exchange_user_id,created_at DESC);
CREATE TABLE public.marketbot_withdrawal_challenges (
 LIKE public.marketbot_customer_challenges INCLUDING ALL
);
