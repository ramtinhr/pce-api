CREATE TABLE public.marketbot_account_rules (
  scope text NOT NULL CHECK (scope IN ('kyc','vip')),
  tier text NOT NULL,
  operation text NOT NULL CHECK (operation IN ('deposit','withdrawal','trade','credit')),
  asset text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  per_transaction numeric(36,18) CHECK (per_transaction > 0),
  daily numeric(36,18) CHECK (daily > 0),
  monthly numeric(36,18) CHECK (monthly > 0),
  fee_bps integer CHECK (fee_bps BETWEEN 0 AND 9999),
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(scope,tier,operation,asset),
  CHECK (scope='vip' OR (tier IN ('0','1','2','3') AND fee_bps IS NULL))
);

CREATE VIEW public.marketbot_funding_history AS
SELECT user_id,'deposit' AS operation,'IRT' AS asset,amount,created_at FROM public.marketbot_payments
 WHERE status NOT IN ('failed','cancelled')
UNION ALL SELECT user_id,'deposit',asset,amount,created_at FROM public.marketbot_crypto_deposits
UNION ALL SELECT exchange_user_id,'withdrawal',asset,amount,created_at FROM public.miniapp_withdrawals
 WHERE status NOT IN ('cancelled','rejected')
UNION ALL SELECT user_id,'withdrawal',asset,amount,created_at FROM public.marketbot_crypto_withdrawals
 WHERE status NOT IN ('cancelled','rejected');

-- Null limits are unbounded. PostgreSQL LEAST ignores null arguments.
CREATE FUNCTION public.marketbot_account_policy(customer uuid, op text, coin text)
RETURNS TABLE(enabled boolean, per_transaction numeric, daily numeric, monthly numeric,
              daily_remaining numeric, monthly_remaining numeric, fee_bps integer)
LANGUAGE sql STABLE AS $$
WITH rules AS (
 SELECT coalesce(k.enabled,true) AND coalesce(v.enabled,b.enabled,true) AS allowed,
        least(k.per_transaction,coalesce(v.per_transaction,b.per_transaction)) AS tx,
        least(k.daily,coalesce(v.daily,b.daily)) AS day_limit,
        least(k.monthly,coalesce(v.monthly,b.monthly)) AS month_limit,
        coalesce(v.fee_bps,b.fee_bps,0) AS rate
 FROM exchange.users u
 LEFT JOIN public.marketbot_account_rules k ON k.scope='kyc' AND k.tier=u.kyc_level::text AND k.operation=op AND k.asset=coin
 LEFT JOIN public.marketbot_account_rules b ON b.scope='vip' AND b.tier='standard' AND b.operation=op AND b.asset=coin
 LEFT JOIN public.marketbot_account_rules v ON v.scope='vip' AND v.tier=u.fee_group_code AND v.operation=op AND v.asset=coin
 WHERE u.id=customer
), usage AS (
 SELECT coalesce(sum(amount) FILTER (WHERE created_at > now()-interval '24 hours'),0) AS day_used,
        coalesce(sum(amount),0) AS month_used
 FROM public.marketbot_funding_history
 WHERE user_id=customer AND operation=op AND asset=coin AND created_at > now()-interval '720 hours'
)
SELECT allowed,trim_scale(tx),trim_scale(day_limit),trim_scale(month_limit),
       CASE WHEN day_limit IS NOT NULL THEN trim_scale(greatest(0,day_limit-day_used)) END,
       CASE WHEN month_limit IS NOT NULL THEN trim_scale(greatest(0,month_limit-month_used)) END, rate
FROM rules CROSS JOIN usage
$$;

ALTER TABLE public.marketbot_payments ADD COLUMN platform_fee numeric(15,0) NOT NULL DEFAULT 0;
ALTER TABLE public.marketbot_crypto_deposits ADD COLUMN platform_fee numeric(36,18) NOT NULL DEFAULT 0;
ALTER TABLE public.miniapp_withdrawals ADD COLUMN platform_fee numeric(36,18) NOT NULL DEFAULT 0;
ALTER TABLE public.marketbot_crypto_withdrawals ADD COLUMN platform_fee numeric(36,18) NOT NULL DEFAULT 0;

CREATE FUNCTION public.marketbot_check_funding() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  customer uuid;
  coin text;
  rule record;
BEGIN
  IF TG_TABLE_NAME='miniapp_withdrawals' THEN customer:=NEW.exchange_user_id;
  ELSE customer:=NEW.user_id; END IF;
  IF TG_TABLE_NAME='marketbot_payments' THEN
    coin:='IRT';
    -- The payment repository locks this user before attempting an idempotent insert.
    IF EXISTS (SELECT 1 FROM public.marketbot_payments WHERE user_id=customer AND request_key=NEW.request_key)
      THEN RETURN NEW; END IF;
  ELSE coin:=NEW.asset; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('funding:'||customer::text,0));
  SELECT * INTO STRICT rule FROM public.marketbot_account_policy(customer,TG_ARGV[0],coin);
  IF NOT rule.enabled OR NEW.amount > least(rule.per_transaction,rule.daily_remaining,rule.monthly_remaining) THEN
    RAISE EXCEPTION 'Funding operation restricted or allowance exceeded' USING ERRCODE='P2601';
  END IF;
  NEW.platform_fee:=trunc(NEW.amount*rule.fee_bps*0.0001,CASE WHEN coin='IRT' THEN 0 ELSE 18 END);
  RETURN NEW;
END $$;

CREATE TRIGGER funding_limits BEFORE INSERT ON public.marketbot_payments
FOR EACH ROW EXECUTE FUNCTION public.marketbot_check_funding('deposit');
CREATE TRIGGER funding_limits BEFORE INSERT ON public.marketbot_crypto_deposits
FOR EACH ROW EXECUTE FUNCTION public.marketbot_check_funding('deposit');
CREATE TRIGGER funding_limits BEFORE INSERT ON public.miniapp_withdrawals
FOR EACH ROW EXECUTE FUNCTION public.marketbot_check_funding('withdrawal');
CREATE TRIGGER funding_limits BEFORE INSERT ON public.marketbot_crypto_withdrawals
FOR EACH ROW EXECUTE FUNCTION public.marketbot_check_funding('withdrawal');

-- Withdrawal amounts are the amount sent. Collect the additional fee once
-- after insertion and reverse it if the principal is released.
CREATE FUNCTION public.marketbot_withdrawal_fee() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE customer uuid; delta numeric; wallet record;
BEGIN
  IF TG_OP='UPDATE' AND NEW.platform_fee IS DISTINCT FROM OLD.platform_fee THEN
    RAISE EXCEPTION 'withdrawal fee is immutable';
  END IF;
  IF NEW.platform_fee=0 THEN RETURN NULL; END IF;
  IF TG_OP='INSERT' THEN
    delta:=-NEW.platform_fee;
  ELSIF NEW.status IN ('cancelled','rejected') AND OLD.status IN ('pending','processing') THEN
    delta:=NEW.platform_fee;
  ELSE RETURN NULL; END IF;
  IF TG_TABLE_NAME='miniapp_withdrawals' THEN customer:=NEW.exchange_user_id;
  ELSE customer:=NEW.user_id; END IF;
  UPDATE exchange.wallets SET available=available+delta,updated_at=now()
    WHERE user_id=customer AND asset=NEW.asset AND available+delta>=0
    RETURNING * INTO wallet;
  IF NOT FOUND THEN RAISE EXCEPTION 'Insufficient funds for fee' USING ERRCODE='P2602'; END IF;
  INSERT INTO exchange.wallet_entries(wallet_id,user_id,asset,kind,amount,available_delta,
    available_after,frozen_after,locked_after,reference_type,reference_id,actor,reason)
  VALUES(wallet.id,customer,NEW.asset,CASE WHEN delta<0 THEN 'debit' ELSE 'credit' END,
    NEW.platform_fee,delta,wallet.available,wallet.frozen,wallet.locked,'withdrawal_fee',NEW.id::text,
    'funding-policy',CASE WHEN delta<0 THEN 'Withdrawal fee' ELSE 'Withdrawal fee refund' END);
  RETURN NULL;
END $$;
CREATE TRIGGER withdrawal_fee AFTER INSERT OR UPDATE ON public.miniapp_withdrawals
FOR EACH ROW EXECUTE FUNCTION public.marketbot_withdrawal_fee();
CREATE TRIGGER withdrawal_fee AFTER INSERT OR UPDATE ON public.marketbot_crypto_withdrawals
FOR EACH ROW EXECUTE FUNCTION public.marketbot_withdrawal_fee();
REVOKE ALL ON FUNCTION public.marketbot_check_funding(), public.marketbot_withdrawal_fee() FROM PUBLIC;
