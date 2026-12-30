CREATE TABLE public.cash_sites (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), address text NOT NULL,
 latitude float8 NOT NULL CHECK(latitude BETWEEN -90 AND 90),
 longitude float8 NOT NULL CHECK(longitude BETWEEN -180 AND 180),
 available integer NOT NULL DEFAULT 0 CHECK(available >= 0)
);
CREATE TABLE public.cash_receipts (
 reference text PRIMARY KEY, site_id uuid NOT NULL REFERENCES public.cash_sites,
 amount integer NOT NULL CHECK(amount > 0), received_by text NOT NULL,
 received_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.cash_orders (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 buyer uuid NOT NULL REFERENCES exchange.users, receiver uuid NOT NULL REFERENCES exchange.users,
 amount integer NOT NULL CHECK(amount > 0), latitude float8 NOT NULL, longitude float8 NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','completed','rejected','cancelled')),
 decided_by text, decided_at timestamptz, payment_reference text UNIQUE,
 cancelled_by text, cancelled_at timestamptz
);
CREATE INDEX ON public.cash_orders(buyer,created_at);
CREATE INDEX ON public.cash_orders(receiver,created_at);
CREATE TABLE public.cash_pickups (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL REFERENCES public.cash_orders,
 site_id uuid NOT NULL REFERENCES public.cash_sites, amount integer NOT NULL CHECK(amount > 0),
 buyer_verified timestamptz, receiver_verified timestamptz,
 released_by text, released_at timestamptz, UNIQUE(order_id, site_id)
);
