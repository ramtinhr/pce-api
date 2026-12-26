CREATE TABLE public.marketbot_authenticators (
  realm text NOT NULL CHECK (realm IN ('customer', 'admin')),
  account_id text NOT NULL,
  secret text,
  pending_secret text,
  pending_until timestamptz,
  failed_attempts integer NOT NULL DEFAULT 0,
  attempts_until timestamptz,
  last_step bigint NOT NULL DEFAULT -1,
  PRIMARY KEY (realm, account_id)
);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'marketbot_api_runtime') THEN
    GRANT SELECT, INSERT, UPDATE ON public.marketbot_authenticators TO marketbot_api_runtime;
  END IF;
END $$;
