-- Secrets deliberately stay outside the API database.
CREATE TABLE public.marketbot_hd_wallets (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.marketbot_hd_addresses (
  wallet_id text NOT NULL REFERENCES public.marketbot_hd_wallets(id),
  network text NOT NULL CHECK (network IN ('BTC','DOGE','ERC20','BEP20','TRC20','SOL','XRP','ADA')),
  owner_id text NOT NULL,
  child_index integer NOT NULL CHECK (child_index >= 0),
  derivation_path text NOT NULL,
  address text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (wallet_id, network, owner_id),
  UNIQUE (wallet_id, network, child_index),
  UNIQUE (network, address)
);
