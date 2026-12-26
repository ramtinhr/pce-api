CREATE TABLE public.marketbot_kyc_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES exchange.users(id),
  target_level integer NOT NULL CHECK (target_level BETWEEN 1 AND 3),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz,
  reviewer text,
  reason text,
  CHECK ((status = 'pending') = (reviewed_at IS NULL)),
  CHECK ((reviewed_at IS NULL AND reviewer IS NULL AND reason IS NULL)
      OR (reviewed_at IS NOT NULL AND reviewer IS NOT NULL AND reason IS NOT NULL))
);
CREATE UNIQUE INDEX marketbot_kyc_one_pending
  ON public.marketbot_kyc_reviews(user_id) WHERE status = 'pending';
CREATE INDEX marketbot_kyc_review_queue ON public.marketbot_kyc_reviews(status, created_at, id);
