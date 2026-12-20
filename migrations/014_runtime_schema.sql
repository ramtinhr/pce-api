-- Runtime services check schema readiness; only deployment performs DDL.

CREATE TABLE IF NOT EXISTS public.dashboard_admins (
  id                  BIGSERIAL PRIMARY KEY,
  username            TEXT NOT NULL UNIQUE,
  password_hash       TEXT NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by          BIGINT REFERENCES public.dashboard_admins(id) ON DELETE SET NULL,
  password_changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at       TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS public.dashboard_sessions (
  token_hash   TEXT PRIMARY KEY,
  admin_id     BIGINT NOT NULL REFERENCES public.dashboard_admins(id) ON DELETE CASCADE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL,
  ip           TEXT,
  user_agent   TEXT
);
CREATE INDEX IF NOT EXISTS dashboard_sessions_admin_idx ON public.dashboard_sessions (admin_id);


CREATE TABLE IF NOT EXISTS public.marketbot_bank_accounts (
  id UUID PRIMARY KEY, exchange_user_id UUID NOT NULL,
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
  holder_name TEXT NOT NULL CHECK (length(holder_name) BETWEEN 1 AND 120),
  iban TEXT NOT NULL CHECK (iban ~ '^IR[0-9]{24}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), archived_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS marketbot_bank_accounts_active_iban
  ON public.marketbot_bank_accounts(exchange_user_id, iban) WHERE archived_at IS NULL;

CREATE TABLE IF NOT EXISTS public.marketbot_withdrawal_reviews (
id BIGSERIAL PRIMARY KEY, withdrawal_id UUID NOT NULL, actor TEXT NOT NULL,
action TEXT NOT NULL, reason TEXT NOT NULL, before_record JSONB NOT NULL,
after_record JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
