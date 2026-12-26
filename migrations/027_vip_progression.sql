ALTER TABLE public.marketbot_fee_groups ADD COLUMN threshold_irt numeric(18,0) UNIQUE
 CHECK (threshold_irt IS NULL OR (threshold_irt > 0 AND code NOT IN ('standard','institutional')));

-- Only price Standard on a fresh install. Preserve existing operator rates, including zero.
UPDATE public.marketbot_fee_groups SET maker_fee_bps=20,taker_fee_bps=25
 WHERE code='standard' AND EXISTS (SELECT FROM public.marketbot_api_migrations
 WHERE version='022_trading_fee_groups' AND applied_at=now());
INSERT INTO public.marketbot_fee_groups(code,maker_fee_bps,taker_fee_bps,threshold_irt)
SELECT tier, least(maker_fee_bps,maker),least(taker_fee_bps,taker),threshold
FROM public.marketbot_fee_groups CROSS JOIN (VALUES
 ('vip1',15,20,100000000),('vip2',10,15,1000000000),
 ('vip3',5,10,10000000000),('institutional',5,10,NULL)
) defaults(tier,maker,taker,threshold) WHERE code='standard'
ON CONFLICT DO NOTHING;

INSERT INTO public.marketbot_account_rules(scope,tier,operation,asset,enabled,daily,monthly,updated_by)
SELECT 'kyc',level::text,op,coin,level>0 AND (op!='credit' OR level>=2),
 cap,cap*30,'migration-027'
FROM generate_series(0,3) level
CROSS JOIN (
 SELECT op,coin FROM unnest(ARRAY['deposit','withdrawal']) op CROSS JOIN
 unnest(ARRAY['IRT','USDT','BTC','TRX','ETH','BNB','DOGE','SOL','XRP','ADA','USDC','SHIB']) coin
 UNION ALL SELECT 'trade','*' UNION ALL SELECT 'credit','*'
) operations
CROSS JOIN LATERAL (SELECT CASE
 WHEN coin='IRT' THEN (ARRAY[50000000,200000000,1000000000])[level] * (CASE WHEN op='deposit' THEN 2::bigint ELSE 1 END)
 WHEN coin IN ('USDT','USDC') THEN (ARRAY[500,1000,2000])[level] * (CASE WHEN op='deposit' THEN 5 ELSE 1 END)
 END AS cap) limits
ON CONFLICT DO NOTHING;

CREATE INDEX vip_spot_buy ON exchange.trades(buy_user_id,executed_at);
CREATE INDEX vip_spot_sell ON exchange.trades(sell_user_id,executed_at);
CREATE INDEX vip_auction_buy ON public.miniapp_auction_trades(buy_user_id,executed_at);
CREATE INDEX vip_auction_sell ON public.miniapp_auction_trades(sell_user_id,executed_at);

-- Resolve at read time so expiry does not depend on a scheduled job.
CREATE VIEW public.marketbot_vip AS
SELECT u.id AS user_id,u.fee_group_code AS manual_group,volume_irt,
 coalesce(u.fee_group_code,earned.code,'standard') AS effective_group,
 upcoming.code AS next_group,upcoming.threshold_irt AS next_threshold_irt
FROM exchange.users u
CROSS JOIN LATERAL (
 SELECT trim_scale(coalesce(sum(price*quantity),0)) AS volume_irt
 FROM (SELECT buy_user_id,sell_user_id,symbol,price,quantity,executed_at FROM exchange.trades
 UNION ALL SELECT buy_user_id,sell_user_id,symbol,price,quantity,executed_at FROM public.miniapp_auction_trades) fills
 WHERE (buy_user_id=u.id OR sell_user_id=u.id) AND buy_user_id IS DISTINCT FROM sell_user_id
 AND right(symbol,4)='_IRT' AND executed_at>now()-interval '720 hours' AND executed_at<=now()
) volume
LEFT JOIN LATERAL (SELECT code FROM public.marketbot_fee_groups WHERE threshold_irt<=volume_irt
 ORDER BY threshold_irt DESC LIMIT 1) earned ON true
LEFT JOIN LATERAL (SELECT code,threshold_irt FROM public.marketbot_fee_groups WHERE threshold_irt>volume_irt
 ORDER BY threshold_irt LIMIT 1) upcoming ON u.fee_group_code IS NULL;
CREATE OR REPLACE VIEW public.marketbot_user_trading_fees AS
SELECT u.id AS user_id, g.code AS fee_group_code,
       g.maker_fee_bps, g.taker_fee_bps,
       COALESCE(r.fee_discount_bps, 0) AS fee_discount_bps,
       g.maker_fee_bps * (10000 - COALESCE(r.fee_discount_bps, 0)) / 10000.0 AS effective_maker_fee_bps,
       g.taker_fee_bps * (10000 - COALESCE(r.fee_discount_bps, 0)) / 10000.0 AS effective_taker_fee_bps
FROM exchange.users u
JOIN public.marketbot_vip v ON v.user_id=u.id
JOIN public.marketbot_fee_groups g ON g.code=v.effective_group
LEFT JOIN public.marketbot_referral_codes r ON r.id = u.referred_by_code_id AND r.owner_id <> u.id;
CREATE FUNCTION public.marketbot_group_policy(customer uuid, op text, coin text, effective_group text)
RETURNS TABLE(enabled boolean, per_transaction numeric, daily numeric, monthly numeric,
              daily_remaining numeric, monthly_remaining numeric, fee_bps integer)
LANGUAGE sql STABLE AS $$
WITH rules AS (
 SELECT coalesce(k.enabled,u.kyc_level>0,false) AND coalesce(v.enabled,b.enabled,true) AS allowed,
        least(k.per_transaction,coalesce(v.per_transaction,b.per_transaction)) AS tx,
        least(k.daily,coalesce(v.daily,b.daily)) AS day_limit,
        least(k.monthly,coalesce(v.monthly,b.monthly)) AS month_limit,
        coalesce(v.fee_bps,b.fee_bps,0) AS rate
 FROM exchange.users u
 LEFT JOIN public.marketbot_account_rules k ON k.scope='kyc' AND k.tier=u.kyc_level::text AND k.operation=op AND k.asset=coin
 LEFT JOIN public.marketbot_account_rules b ON b.scope='vip' AND b.tier='standard' AND b.operation=op AND b.asset=coin
 LEFT JOIN public.marketbot_account_rules v ON v.scope='vip' AND v.tier=effective_group AND v.operation=op AND v.asset=coin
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

CREATE OR REPLACE FUNCTION public.marketbot_account_policy(customer uuid, op text, coin text)
RETURNS TABLE(enabled boolean, per_transaction numeric, daily numeric, monthly numeric,
              daily_remaining numeric, monthly_remaining numeric, fee_bps integer)
LANGUAGE sql STABLE AS $$
SELECT policy.* FROM public.marketbot_vip vip
CROSS JOIN LATERAL public.marketbot_group_policy(customer,op,coin,vip.effective_group) policy
WHERE vip.user_id=customer
$$;
