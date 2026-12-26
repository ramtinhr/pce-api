ALTER TABLE public.marketbot_kyc_reviews ADD COLUMN identity_image bytea;

-- Return incomplete submissions to the existing resubmission flow.
UPDATE public.marketbot_kyc_reviews
SET status='rejected', reviewer='migration:025', reviewed_at=now(),
    reason='Identity document required. Please resubmit with a valid ID.'
WHERE target_level=1 AND status='pending' AND identity_image IS NULL;

ALTER TABLE public.marketbot_kyc_reviews ADD CONSTRAINT kyc_pending_identity_image
  CHECK (CASE WHEN target_level=1 AND status='pending'
         THEN identity_image IS NOT NULL AND octet_length(identity_image) BETWEEN 1 AND 2097152
         ELSE identity_image IS NULL END);
