CREATE TABLE public.cash_sales (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 user_id uuid NOT NULL REFERENCES exchange.users(id),
 request_key uuid NOT NULL,
 amount integer NOT NULL CHECK(amount > 0),
 asset text NOT NULL CHECK(asset IN ('IRT','USDT','USD')),
 latitude float8 NOT NULL CHECK(latitude BETWEEN -90 AND 90),
 longitude float8 NOT NULL CHECK(longitude BETWEEN -180 AND 180),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','quoted','cancelled','rejected','settled')),
 created_at timestamptz NOT NULL DEFAULT now(),
 site_id uuid REFERENCES public.cash_sites(id),
 rate numeric(19,4) CHECK(rate > 0 AND (asset <> 'USD' OR rate=1) AND (asset <> 'IRT' OR rate=trunc(rate))),
 gross numeric(23,8) CHECK(gross = rate * amount),
 fee numeric(23,8) CHECK(fee >= 0 AND fee < gross),
 net numeric(23,8) GENERATED ALWAYS AS (gross-fee) STORED,
 rejected_by text, rejected_at timestamptz, reviewed_by text, reviewed_at timestamptz, expires_at timestamptz, verified_at timestamptz,
 receipt text UNIQUE REFERENCES public.cash_receipts(reference),
 settled_by text, settled_at timestamptz,
 UNIQUE(user_id,request_key),
 CHECK(status NOT IN ('quoted','settled') OR (rate IS NOT NULL AND gross IS NOT NULL AND fee IS NOT NULL AND site_id IS NOT NULL AND reviewed_by IS NOT NULL AND expires_at IS NOT NULL)),
 CHECK(status <> 'settled' OR (receipt IS NOT NULL AND settled_at IS NOT NULL AND verified_at IS NOT NULL AND settled_by IS NOT NULL AND settled_by <> reviewed_by))
);
CREATE INDEX ON public.cash_sales(user_id,created_at DESC);
CREATE INDEX ON public.cash_sales(created_at DESC);

-- Apply the same deposit limits as other funding channels, including the gross value in usage.
INSERT INTO public.marketbot_account_rules(scope,tier,operation,asset,enabled,per_transaction,daily,monthly,fee_bps,updated_by)
SELECT scope,tier,operation,'USD',enabled,per_transaction,daily,monthly,fee_bps,'migration-032'
FROM public.marketbot_account_rules WHERE asset='USDT' AND operation='deposit'
ON CONFLICT DO NOTHING;
CREATE OR REPLACE VIEW public.marketbot_funding_history AS
SELECT user_id,'deposit' AS operation,'IRT' AS asset,amount,created_at FROM public.marketbot_payments
 WHERE status NOT IN ('failed','cancelled')
UNION ALL SELECT user_id,'deposit',asset,amount,created_at FROM public.marketbot_crypto_deposits
UNION ALL SELECT exchange_user_id,'withdrawal',asset,amount,created_at FROM public.miniapp_withdrawals
 WHERE status NOT IN ('cancelled','rejected')
UNION ALL SELECT user_id,'withdrawal',asset,amount,created_at FROM public.marketbot_crypto_withdrawals
 WHERE status NOT IN ('cancelled','rejected')
UNION ALL SELECT user_id,'deposit',asset,gross,settled_at FROM public.cash_sales WHERE status='settled';
