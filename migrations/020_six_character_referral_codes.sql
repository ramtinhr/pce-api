CREATE FUNCTION public.marketbot_generate_referral_code() RETURNS text
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog AS $$
DECLARE
  candidate text;
BEGIN
  -- Serialize generation so concurrent signups cannot choose the same code.
  PERFORM pg_advisory_xact_lock(684921072);
  LOOP
    candidate := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
    IF NOT EXISTS (SELECT 1 FROM public.marketbot_referral_codes WHERE code = candidate) THEN
      RETURN candidate;
    END IF;
  END LOOP;
END;
$$;

-- Keep previously shared codes valid; all newly generated codes have six characters.
ALTER TABLE public.marketbot_referral_codes
  ALTER COLUMN code SET DEFAULT public.marketbot_generate_referral_code();
