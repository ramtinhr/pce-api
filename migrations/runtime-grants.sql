-- Run with operator credentials after migrations. No passwords belong here.
-- Intentionally explicit: new tables require review before granting runtime access.
BEGIN;
REVOKE CREATE ON SCHEMA public, exchange FROM PUBLIC;
DO $$ BEGIN EXECUTE format('GRANT CONNECT ON DATABASE %I TO marketbot_api_runtime',current_database()); END $$;
GRANT USAGE ON SCHEMA public, exchange TO marketbot_api_runtime;

DO $$
DECLARE relation text; item text[]; permission text;
BEGIN
  FOREACH item SLICE 1 IN ARRAY ARRAY[
    ARRAY['SELECT','public.accounts,public.arbitrage_executions,public.balance_snapshots,public.ledger_entries,public.manual_order_legs,public.manual_orders,public.opportunity_projections,public.provider_health_events,public.provider_request_logs,public.provider_symbol_map,public.ticker_snapshots,public.unresolved_orders,exchange.orders,exchange.trades,public.marketbot_hd_wallets'],
    ARRAY['SELECT,INSERT,UPDATE','public.marketbot_secured_credit_requests,exchange.users,exchange.wallets,public.providers,public.marketbot_bank_accounts,public.marketbot_crypto_limits,public.marketbot_crypto_payouts,public.marketbot_crypto_withdrawals,public.marketbot_financial_requests,public.marketbot_hd_counters,public.marketbot_p2p_commands,public.marketbot_payments,public.marketbot_wallet_reservations,public.miniapp_auction_orders,public.miniapp_p2p_payments,public.miniapp_rial_offers,public.miniapp_withdrawals'],
    ARRAY['SELECT,INSERT','public.marketbot_referral_codes,exchange.wallet_entries,public.marketbot_crypto_deposits,public.marketbot_crypto_reviews,public.marketbot_crypto_transfers,public.marketbot_customer_audit,public.marketbot_hd_addresses,public.marketbot_withdrawal_reviews,public.miniapp_auction_trades'],
    ARRAY['SELECT,INSERT,UPDATE,DELETE','public.dashboard_admins,public.dashboard_sessions,public.marketbot_customer_challenges,public.marketbot_customer_sessions,public.marketbot_withdrawal_challenges']
  ] LOOP
    permission:=item[1];
    FOREACH relation IN ARRAY string_to_array(item[2],',') LOOP
      IF to_regclass(relation) IS NULL THEN
        RAISE NOTICE 'Optional runtime relation absent: %', relation;
        CONTINUE;
      END IF;
      EXECUTE format('GRANT %s ON TABLE %s TO marketbot_api_runtime',permission,to_regclass(relation));
      -- Only the sequences belonging to explicitly insertable tables.
      IF position('INSERT' IN permission)>0 THEN
        FOR relation IN
          SELECT pg_get_serial_sequence(a.attrelid::regclass::text,a.attname)
          FROM pg_attribute a WHERE a.attrelid=to_regclass(relation)
            AND a.attnum>0 AND NOT a.attisdropped
            AND pg_get_serial_sequence(a.attrelid::regclass::text,a.attname) IS NOT NULL
        LOOP
          EXECUTE format('GRANT USAGE,SELECT ON SEQUENCE %s TO marketbot_api_runtime',relation);
        END LOOP;
      END IF;
    END LOOP;
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON public.marketbot_kyc_reviews TO marketbot_api_runtime;
GRANT SELECT, INSERT, UPDATE ON public.marketbot_secured_credit_positions TO marketbot_api_runtime;
GRANT SELECT, INSERT, UPDATE ON public.marketbot_account_rules TO marketbot_api_runtime;
GRANT SELECT ON public.marketbot_funding_history TO marketbot_api_runtime;
GRANT SELECT ON public.marketbot_user_trading_fees TO marketbot_api_runtime;
GRANT SELECT ON public.marketbot_vip TO marketbot_api_runtime;
GRANT SELECT, INSERT, UPDATE ON public.marketbot_fee_groups TO marketbot_api_runtime;
GRANT UPDATE(fee_discount_bps) ON public.marketbot_referral_codes TO marketbot_api_runtime;

-- SELECT FOR UPDATE needs UPDATE on at least one column. Permit locking via
-- created_at only, then reject all runtime UPDATE statements in the trigger.
GRANT UPDATE(created_at) ON public.marketbot_hd_wallets TO marketbot_api_runtime;
CREATE OR REPLACE FUNCTION public.marketbot_hd_runtime_readonly() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_user='marketbot_api_runtime' THEN
    RAISE EXCEPTION 'Runtime cannot modify wallet registrations';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS hd_runtime_readonly ON public.marketbot_hd_wallets;
CREATE TRIGGER hd_runtime_readonly BEFORE UPDATE ON public.marketbot_hd_wallets
  FOR EACH ROW EXECUTE FUNCTION public.marketbot_hd_runtime_readonly();
GRANT SELECT, INSERT, UPDATE ON public.marketbot_authenticators TO marketbot_api_runtime;
GRANT SELECT, INSERT, UPDATE ON public.cash_sales, public.cash_sites, public.cash_orders, public.cash_pickups TO marketbot_api_runtime;
GRANT SELECT, INSERT ON public.cash_receipts, public.cash_transfers TO marketbot_api_runtime;
GRANT SELECT, INSERT, UPDATE(status,reviewer_id,reviewer,reviewed_at,reason) ON public.cash_intakes TO marketbot_api_runtime;
GRANT USAGE, SELECT ON SEQUENCE public.cash_intakes_serial_seq TO marketbot_api_runtime;
GRANT SELECT, INSERT, DELETE ON public.cash_guests TO marketbot_api_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.cash_guest_challenges TO marketbot_api_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.api_jobs, public.api_job_workers TO marketbot_api_runtime;
GRANT SELECT, INSERT ON public.api_job_events,public.api_payout_events TO marketbot_api_runtime;
COMMIT;
