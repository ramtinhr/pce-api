ALTER TABLE public.marketbot_customer_challenges
  ADD COLUMN purpose text NOT NULL DEFAULT 'login' CHECK (purpose IN ('login', 'signup')),
  ADD COLUMN signup_token_hash text UNIQUE,
  ADD COLUMN signup_email text,
  ADD COLUMN email_code_hash text,
  ADD COLUMN email_ip text,
  ADD COLUMN email_sent_at timestamptz,
  ADD COLUMN email_attempts integer NOT NULL DEFAULT 0;

CREATE INDEX marketbot_signup_email_usage
  ON public.marketbot_customer_challenges (signup_email, email_sent_at)
  WHERE email_sent_at IS NOT NULL;
CREATE INDEX marketbot_signup_email_ip_usage
  ON public.marketbot_customer_challenges (email_ip, email_sent_at)
  WHERE email_sent_at IS NOT NULL;
