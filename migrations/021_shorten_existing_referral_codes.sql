-- Keep row IDs unchanged so existing referral attribution remains intact.
LOCK TABLE public.marketbot_referral_codes IN SHARE ROW EXCLUSIVE MODE;
DO $$
DECLARE
  referral_id uuid;
BEGIN
  FOR referral_id IN
    SELECT id FROM public.marketbot_referral_codes
    WHERE length(code) NOT IN (5, 6)
    ORDER BY id
  LOOP
    UPDATE public.marketbot_referral_codes
    SET code = public.marketbot_generate_referral_code()
    WHERE id = referral_id;
  END LOOP;
END;
$$;
