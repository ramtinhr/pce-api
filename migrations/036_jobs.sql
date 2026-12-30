-- PostgreSQL is the source of truth. Redis only receives opaque delivery IDs.
CREATE TABLE public.api_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK(kind IN ('login','signup','withdrawal_otp','guest_otp','pickup_otp','sale_otp','payment','credit','withdrawal','cleanup','ledger_audit')),
  reference uuid NOT NULL,
  state text NOT NULL DEFAULT 'waiting' CHECK(state IN ('waiting','active','retrying','failed','completed','expired','cancelled')),
  failures integer NOT NULL DEFAULT 0, attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL,
  run_at timestamptz NOT NULL DEFAULT now(),
  lease uuid, lease_until timestamptz, expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  error_code text, provider text, actor text, payload jsonb,
  UNIQUE(kind,reference)
);
CREATE INDEX api_jobs_due ON public.api_jobs(run_at) WHERE state IN ('waiting','retrying');
CREATE INDEX api_jobs_stale ON public.api_jobs(lease_until) WHERE state='active';
CREATE INDEX api_jobs_recent ON public.api_jobs(updated_at DESC);
CREATE TABLE public.api_job_events (
  job_id uuid NOT NULL REFERENCES public.api_jobs ON DELETE CASCADE,
  at timestamptz NOT NULL DEFAULT clock_timestamp(), state text NOT NULL,
  attempt integer NOT NULL, actor text, error_code text, provider text
);
CREATE INDEX api_job_trace ON public.api_job_events(job_id,at);
CREATE FUNCTION public.trace_api_job() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' OR OLD.state IS DISTINCT FROM NEW.state OR NEW.attempts<>OLD.attempts THEN
    INSERT INTO public.api_job_events(job_id,state,attempt,actor,error_code,provider)
    VALUES(NEW.id,NEW.state,NEW.attempts,NEW.actor,NEW.error_code,NEW.provider);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER api_job_trace AFTER INSERT OR UPDATE ON public.api_jobs FOR EACH ROW EXECUTE FUNCTION public.trace_api_job();
CREATE TABLE public.api_job_workers (
  id uuid PRIMARY KEY, seen_at timestamptz NOT NULL DEFAULT now()
);

-- Capture custody state changes without copying signing intents or transaction material.
CREATE TABLE public.api_payout_events (
  job_id uuid NOT NULL REFERENCES public.marketbot_crypto_payouts(withdrawal_id),
  at timestamptz NOT NULL DEFAULT clock_timestamp(), state text NOT NULL, attempt integer NOT NULL
);
CREATE INDEX api_payout_trace ON public.api_payout_events(job_id,at);
INSERT INTO public.api_payout_events SELECT withdrawal_id,updated_at,state,attempts FROM public.marketbot_crypto_payouts;
CREATE FUNCTION public.trace_crypto_job() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' OR OLD.state IS DISTINCT FROM NEW.state OR NEW.attempts<>OLD.attempts OR OLD.last_error IS DISTINCT FROM NEW.last_error THEN
    INSERT INTO public.api_payout_events(job_id,state,attempt) VALUES(NEW.withdrawal_id,NEW.state,NEW.attempts);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER crypto_job_trace AFTER INSERT OR UPDATE ON public.marketbot_crypto_payouts FOR EACH ROW EXECUTE FUNCTION public.trace_crypto_job();
CREATE INDEX api_job_provider_stats ON public.api_job_events(at) WHERE provider IS NOT NULL;
CREATE INDEX api_jobs_sms_expiry ON public.api_jobs(expires_at) WHERE state IN ('waiting','retrying') AND expires_at IS NOT NULL;
