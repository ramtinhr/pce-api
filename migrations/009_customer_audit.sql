-- Append-only history for backoffice changes. Financial movements retain their own ledger.
CREATE TABLE public.marketbot_customer_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES exchange.users(id),
  actor text NOT NULL,
  action text NOT NULL,
  before_record jsonb,
  after_record jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX marketbot_customer_audit_history ON public.marketbot_customer_audit(user_id,id DESC);
