CREATE TABLE public.marketbot_referral_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES exchange.users(id) ON DELETE CASCADE,
  code text NOT NULL UNIQUE DEFAULT upper(replace(gen_random_uuid()::text, '-', '')),
  label text,
  signup_goal integer NOT NULL CHECK (signup_goal BETWEEN 1 AND 1000000),
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT marketbot_referral_code_format CHECK (code ~ '^[A-Z0-9_-]{1,128}$')
);
CREATE UNIQUE INDEX marketbot_referral_default_owner
  ON public.marketbot_referral_codes(owner_id) WHERE is_default;
CREATE INDEX marketbot_referral_owner ON public.marketbot_referral_codes(owner_id, created_at DESC);

ALTER TABLE exchange.users ADD COLUMN referred_by_code_id uuid
  REFERENCES public.marketbot_referral_codes(id) ON DELETE SET NULL;
CREATE INDEX users_referred_by_code_id ON exchange.users(referred_by_code_id)
  WHERE referred_by_code_id IS NOT NULL;

CREATE FUNCTION public.marketbot_create_default_referral() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO public.marketbot_referral_codes(owner_id, signup_goal, is_default)
  VALUES (NEW.id, 5, true);
  RETURN NEW;
END;
$$;

CREATE TRIGGER marketbot_default_referral AFTER INSERT ON exchange.users
FOR EACH ROW EXECUTE FUNCTION public.marketbot_create_default_referral();

INSERT INTO public.marketbot_referral_codes(owner_id, signup_goal, is_default)
SELECT id, 5, true FROM exchange.users;
