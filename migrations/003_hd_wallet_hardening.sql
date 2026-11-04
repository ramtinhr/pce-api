ALTER TABLE public.marketbot_hd_wallets ADD COLUMN scheme text NOT NULL DEFAULT 'trust-core-mainnet-v1' CHECK (scheme = 'trust-core-mainnet-v1');
ALTER TABLE public.marketbot_hd_wallets ADD COLUMN identity_address text;
-- Previously registered wallets require explicit verification before allocation.
ALTER TABLE public.marketbot_hd_wallets ADD COLUMN enabled boolean NOT NULL DEFAULT false;
ALTER TABLE public.marketbot_hd_wallets ADD CONSTRAINT verified_hd_identity CHECK (NOT enabled OR (identity_address IS NOT NULL AND length(identity_address) BETWEEN 1 AND 256));
CREATE TABLE public.marketbot_hd_counters (
 wallet_id text NOT NULL REFERENCES public.marketbot_hd_wallets(id),
 network text NOT NULL,
 next_index bigint NOT NULL CHECK (next_index BETWEEN 0 AND 2147483648),
 PRIMARY KEY(wallet_id,network)
);
INSERT INTO public.marketbot_hd_counters SELECT wallet_id,network,max(child_index)::bigint+1 FROM public.marketbot_hd_addresses GROUP BY wallet_id,network;
CREATE FUNCTION public.marketbot_hd_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'HD address and wallet identity records are immutable'; END $$;
CREATE TRIGGER hd_addresses_immutable BEFORE UPDATE OR DELETE ON public.marketbot_hd_addresses FOR EACH ROW EXECUTE FUNCTION public.marketbot_hd_immutable();
CREATE FUNCTION public.marketbot_hd_identity_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'HD wallets cannot be deleted'; END IF;
 IF NEW.id IS DISTINCT FROM OLD.id OR NEW.scheme IS DISTINCT FROM OLD.scheme OR (OLD.identity_address IS NOT NULL AND NEW.identity_address IS DISTINCT FROM OLD.identity_address) THEN
 RAISE EXCEPTION 'HD wallet identity is immutable'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER hd_wallet_identity_immutable BEFORE UPDATE OR DELETE ON public.marketbot_hd_wallets FOR EACH ROW EXECUTE FUNCTION public.marketbot_hd_identity_immutable();
