-- Shared with the Mini App: both clients trade on the same auction book.
CREATE TABLE IF NOT EXISTS miniapp_auction_orders (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seq              BIGSERIAL,
  exchange_user_id UUID NOT NULL,
  symbol           TEXT NOT NULL,
  side             TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
  price            NUMERIC(36,18) NOT NULL CHECK (price > 0),
  quantity         NUMERIC(36,18) NOT NULL CHECK (quantity > 0),
  filled_quantity  NUMERIC(36,18) NOT NULL DEFAULT 0 CHECK (filled_quantity >= 0),
  filled_quote     NUMERIC(36,18) NOT NULL DEFAULT 0 CHECK (filled_quote >= 0),
  held             NUMERIC(36,18) NOT NULL DEFAULT 0 CHECK (held >= 0),
  status           TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'partial', 'filled', 'cancelled')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS miniapp_auction_orders_book_idx ON miniapp_auction_orders (symbol, side, price, seq)
  WHERE status IN ('open', 'partial');
CREATE INDEX IF NOT EXISTS miniapp_auction_orders_user_idx ON miniapp_auction_orders (exchange_user_id, created_at DESC);
-- What the poster adds to an offer, shown with it on the board.
ALTER TABLE miniapp_auction_orders ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 120);

CREATE TABLE IF NOT EXISTS miniapp_auction_trades (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seq           BIGSERIAL,
  symbol        TEXT NOT NULL,
  price         NUMERIC(36,18) NOT NULL CHECK (price > 0),
  quantity      NUMERIC(36,18) NOT NULL CHECK (quantity > 0),
  taker_side    TEXT NOT NULL CHECK (taker_side IN ('buy', 'sell')),
  buy_order_id  UUID NOT NULL,
  sell_order_id UUID NOT NULL,
  buy_user_id   UUID NOT NULL,
  sell_user_id  UUID NOT NULL,
  executed_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS miniapp_auction_trades_symbol_idx ON miniapp_auction_trades (symbol, seq DESC);
CREATE INDEX IF NOT EXISTS miniapp_auction_trades_buyer_idx ON miniapp_auction_trades (buy_user_id, seq DESC);
CREATE INDEX IF NOT EXISTS miniapp_auction_trades_seller_idx ON miniapp_auction_trades (sell_user_id, seq DESC);

-- Every API instance and the Mini App observe commits from the shared book.
CREATE OR REPLACE FUNCTION public.marketbot_auction_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('marketbot_auction_changed', NEW.symbol);
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS marketbot_auction_order_changed ON public.miniapp_auction_orders;
CREATE TRIGGER marketbot_auction_order_changed AFTER INSERT OR UPDATE ON public.miniapp_auction_orders
  FOR EACH ROW EXECUTE FUNCTION public.marketbot_auction_changed();
DROP TRIGGER IF EXISTS marketbot_auction_trade_changed ON public.miniapp_auction_trades;
CREATE TRIGGER marketbot_auction_trade_changed AFTER INSERT ON public.miniapp_auction_trades
  FOR EACH ROW EXECUTE FUNCTION public.marketbot_auction_changed();
