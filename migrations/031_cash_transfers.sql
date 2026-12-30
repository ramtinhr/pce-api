-- Fail safely if an earlier installation has split pickups requiring reconciliation.
CREATE UNIQUE INDEX cash_one_pickup ON public.cash_pickups(order_id);

CREATE TABLE public.cash_transfers (
  reference text PRIMARY KEY,
  from_site_id uuid NOT NULL REFERENCES public.cash_sites,
  to_site_id uuid NOT NULL REFERENCES public.cash_sites,
  amount integer NOT NULL CHECK (amount > 0),
  recorded_by text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CHECK (from_site_id <> to_site_id)
);
