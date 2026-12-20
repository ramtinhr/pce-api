ALTER TABLE public.marketbot_withdrawal_challenges ADD COLUMN intent_hash text;
-- Legacy phone-only codes must not authorize withdrawals after this upgrade.
UPDATE public.marketbot_withdrawal_challenges SET consumed_at=now() WHERE consumed_at IS NULL;
