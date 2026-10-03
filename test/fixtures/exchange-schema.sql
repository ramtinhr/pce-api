-- Copy of SCHEMA_SQL in marketbot-engine/src/exchange/schema.ts, which owns
-- the exchange schema. Regenerate it from there when that file changes.
CREATE SCHEMA IF NOT EXISTS exchange;

CREATE TABLE IF NOT EXISTS exchange.users (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username     text NOT NULL UNIQUE,
  display_name text NOT NULL,
  -- Demo users can be credited test funds from the dashboard; nobody else can.
  is_demo      boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Customers. Created by marketbot-api only; the engine reads a user's status
-- when an order is placed and refuses anyone not active.
ALTER TABLE exchange.users
  ADD COLUMN IF NOT EXISTS first_name        text,
  ADD COLUMN IF NOT EXISTS last_name         text,
  ADD COLUMN IF NOT EXISTS email             text,
  ADD COLUMN IF NOT EXISTS phone             text,
  ADD COLUMN IF NOT EXISTS national_id       text,
  ADD COLUMN IF NOT EXISTS birth_date        date,
  ADD COLUMN IF NOT EXISTS status            text NOT NULL DEFAULT 'active'
    CHECK (status IN ('pending', 'active', 'suspended', 'closed')),
  ADD COLUMN IF NOT EXISTS status_reason     text,
  ADD COLUMN IF NOT EXISTS status_changed_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS kyc_level         smallint NOT NULL DEFAULT 0 CHECK (kyc_level BETWEEN 0 AND 3),
  ADD COLUMN IF NOT EXISTS note              text,
  ADD COLUMN IF NOT EXISTS created_by        text,
  ADD COLUMN IF NOT EXISTS updated_at        timestamptz NOT NULL DEFAULT now();
CREATE UNIQUE INDEX IF NOT EXISTS users_email_key ON exchange.users (lower(email)) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_phone_key ON exchange.users (phone) WHERE phone IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_national_id_key ON exchange.users (national_id) WHERE national_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS users_status_idx ON exchange.users (status, created_at DESC);

-- One wallet per user and asset. Its money is in three places:
--   available - free to trade, debit or freeze
--   frozen    - held by an admin (compliance, dispute); nothing can spend it
--   locked    - held by the user's open orders; only the engine moves it
-- A frozen *wallet* (status) cannot place orders or be debited, but still
-- receives credits and trade proceeds.
--
-- This table was exchange.balances before wallets had a status, an id and a
-- frozen amount; a database that still has that is renamed in place.
DO $$
BEGIN
  IF to_regclass('exchange.balances') IS NOT NULL AND to_regclass('exchange.wallets') IS NULL THEN
    ALTER TABLE exchange.balances RENAME TO wallets;
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS exchange.wallets (
  user_id    uuid NOT NULL REFERENCES exchange.users (id),
  asset      text NOT NULL,
  available  numeric(36,18) NOT NULL DEFAULT 0 CHECK (available >= 0),
  locked     numeric(36,18) NOT NULL DEFAULT 0 CHECK (locked >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, asset)
);
ALTER TABLE exchange.wallets
  ADD COLUMN IF NOT EXISTS id         uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS frozen     numeric(36,18) NOT NULL DEFAULT 0 CHECK (frozen >= 0),
  ADD COLUMN IF NOT EXISTS status     text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'frozen', 'closed')),
  ADD COLUMN IF NOT EXISTS status_reason     text,
  ADD COLUMN IF NOT EXISTS status_changed_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
CREATE UNIQUE INDEX IF NOT EXISTS wallets_id_key ON exchange.wallets (id);

-- Every movement of every wallet, append-only, with the wallet as it stood
-- after it. Summing a wallet's deltas gives its balances.
CREATE TABLE IF NOT EXISTS exchange.wallet_entries (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  wallet_id       uuid NOT NULL REFERENCES exchange.wallets (id),
  user_id         uuid NOT NULL REFERENCES exchange.users (id),
  asset           text NOT NULL,
  kind            text NOT NULL
    CHECK (kind IN ('opening', 'credit', 'debit', 'freeze', 'unfreeze', 'lock', 'unlock', 'trade')),
  -- What the entry was about, unsigned; the deltas say where it went.
  amount          numeric(36,18) NOT NULL CHECK (amount >= 0),
  available_delta numeric(36,18) NOT NULL DEFAULT 0,
  frozen_delta    numeric(36,18) NOT NULL DEFAULT 0,
  locked_delta    numeric(36,18) NOT NULL DEFAULT 0,
  available_after numeric(36,18) NOT NULL,
  frozen_after    numeric(36,18) NOT NULL,
  locked_after    numeric(36,18) NOT NULL,
  -- 'order', 'trade', 'faucet', 'deposit', 'withdrawal', 'adjustment', ...
  reference_type  text,
  reference_id    text,
  reason          text,
  -- 'engine', 'migration', or 'admin:<username>'.
  actor           text NOT NULL,
  -- A retried request with the same key is answered with this entry, not repeated.
  idempotency_key text UNIQUE,
  details         jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wallet_entries_wallet_idx ON exchange.wallet_entries (wallet_id, id DESC);
CREATE INDEX IF NOT EXISTS wallet_entries_user_idx ON exchange.wallet_entries (user_id, id DESC);

-- Wallets that held money before the ledger existed start it with what they held.
INSERT INTO exchange.wallet_entries
  (wallet_id, user_id, asset, kind, amount, available_delta, frozen_delta, locked_delta,
   available_after, frozen_after, locked_after, reason, actor)
SELECT w.id, w.user_id, w.asset, 'opening', w.available + w.frozen + w.locked, w.available, w.frozen, w.locked,
       w.available, w.frozen, w.locked, 'balance before the wallet ledger', 'migration'
FROM exchange.wallets w
WHERE w.available + w.frozen + w.locked > 0
  AND NOT EXISTS (SELECT 1 FROM exchange.wallet_entries e WHERE e.wallet_id = w.id);

CREATE TABLE IF NOT EXISTS exchange.orders (
  id              uuid PRIMARY KEY,
  -- Time priority when the book is rebuilt from this table on start.
  seq             bigint GENERATED ALWAYS AS IDENTITY,
  user_id         uuid NOT NULL REFERENCES exchange.users (id),
  symbol          text NOT NULL,
  side            text NOT NULL CHECK (side IN ('buy', 'sell')),
  price           numeric(36,18) NOT NULL CHECK (price > 0),
  quantity        numeric(36,18) NOT NULL CHECK (quantity > 0),
  filled_quantity numeric(36,18) NOT NULL DEFAULT 0,
  filled_quote    numeric(36,18) NOT NULL DEFAULT 0,
  -- Funds the order still holds: Toman for a buy, the base asset for a sell.
  locked          numeric(36,18) NOT NULL DEFAULT 0 CHECK (locked >= 0),
  status          text NOT NULL CHECK (status IN ('open', 'partial', 'filled', 'cancelled')),
  created_at      timestamptz NOT NULL,
  updated_at      timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS orders_open_idx ON exchange.orders (symbol, seq) WHERE status IN ('open', 'partial');
CREATE INDEX IF NOT EXISTS orders_user_idx ON exchange.orders (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS exchange.trades (
  id            uuid PRIMARY KEY,
  seq           bigint GENERATED ALWAYS AS IDENTITY,
  symbol        text NOT NULL,
  price         numeric(36,18) NOT NULL,
  quantity      numeric(36,18) NOT NULL,
  taker_side    text NOT NULL CHECK (taker_side IN ('buy', 'sell')),
  buy_order_id  uuid REFERENCES exchange.orders (id),
  sell_order_id uuid REFERENCES exchange.orders (id),
  buy_user_id   uuid REFERENCES exchange.users (id),
  sell_user_id  uuid REFERENCES exchange.users (id),
  -- The venue whose liquidity was the other side, when one side was not a user.
  venue         text,
  executed_at   timestamptz NOT NULL
);
-- Live mode: the order the bot placed on the venue for this trade.
ALTER TABLE exchange.trades ADD COLUMN IF NOT EXISTS venue_order_id text;
CREATE INDEX IF NOT EXISTS trades_symbol_idx ON exchange.trades (symbol, seq DESC);
CREATE INDEX IF NOT EXISTS trades_buy_user_idx ON exchange.trades (buy_user_id, seq DESC);
CREATE INDEX IF NOT EXISTS trades_sell_user_idx ON exchange.trades (sell_user_id, seq DESC);
