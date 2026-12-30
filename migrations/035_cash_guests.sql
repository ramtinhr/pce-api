-- A NULL receiver denotes an in-person guest, never a self pickup.
ALTER TABLE public.cash_orders ALTER COLUMN receiver DROP NOT NULL;
CREATE TABLE public.cash_guests (
  order_id uuid PRIMARY KEY REFERENCES public.cash_orders,
  full_name text NOT NULL,
  phone text NOT NULL,
  national_id text NOT NULL,
  card bytea NOT NULL
);
CREATE TABLE public.cash_guest_challenges (
  LIKE public.marketbot_withdrawal_challenges INCLUDING ALL
);
