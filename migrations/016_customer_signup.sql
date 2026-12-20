ALTER TABLE exchange.users
  ADD COLUMN IF NOT EXISTS first_name text,
  ADD COLUMN IF NOT EXISTS last_name text,
  ADD COLUMN IF NOT EXISTS email text,
  ADD COLUMN IF NOT EXISTS phone text,
  ADD COLUMN IF NOT EXISTS national_id text,
  ADD COLUMN IF NOT EXISTS referral_id text,
  ADD COLUMN IF NOT EXISTS signup_completed_at timestamptz;

-- Existing accounts and backoffice-created users may have incomplete profiles.
-- The signup flow sets signup_completed_at in the same write as the profile.
ALTER TABLE exchange.users
  ALTER COLUMN email DROP NOT NULL,
  ALTER COLUMN referral_id DROP NOT NULL,
  ADD CONSTRAINT users_completed_signup_profile_check CHECK (
    signup_completed_at IS NULL OR (
      COALESCE(phone ~ '[^[:space:]]', false)
      AND COALESCE(national_id ~ '[^[:space:]]', false)
      AND COALESCE(first_name ~ '[^[:space:]]', false)
      AND COALESCE(last_name ~ '[^[:space:]]', false)
    )
  );
