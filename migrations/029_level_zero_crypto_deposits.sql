-- Enable the seeded crypto deposit rules while preserving operator overrides.
UPDATE public.marketbot_account_rules
SET enabled = true, updated_by = 'migration-029', updated_at = now()
WHERE scope = 'kyc'
  AND tier = '0'
  AND operation = 'deposit'
  AND asset <> 'IRT'
  AND updated_by = 'migration-027'
  AND NOT enabled;
