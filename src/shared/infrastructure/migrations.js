import { readFileSync } from 'node:fs';
import { withTransaction } from './db.js';

const migrations = [
  ['001_financial_requests_and_reservations', new URL('../../../migrations/001_financial_requests_and_reservations.sql', import.meta.url)],
  ['002_hd_wallet_addresses', new URL('../../../migrations/002_hd_wallet_addresses.sql', import.meta.url)],
  ['003_hd_wallet_hardening', new URL('../../../migrations/003_hd_wallet_hardening.sql', import.meta.url)],
  ['004_customer_identity', new URL('../../../migrations/004_customer_identity.sql', import.meta.url)],
  ['005_customer_crypto', new URL('../../../migrations/005_customer_crypto.sql', import.meta.url)],
  ['006_customer_p2p', new URL('../../../migrations/006_customer_p2p.sql', import.meta.url)],
  ['007_customer_payments', new URL('../../../migrations/007_customer_payments.sql', import.meta.url)],
  ['008_p2p_engine_commands', new URL('../../../migrations/008_p2p_engine_commands.sql', import.meta.url)],
  ['009_customer_audit', new URL('../../../migrations/009_customer_audit.sql', import.meta.url)],
  ['010_customer_withdrawals', new URL('../../../migrations/010_customer_withdrawals.sql', import.meta.url)],
  ['011_customer_trading', new URL('../../../migrations/011_customer_trading.sql', import.meta.url)],
  ['012_crypto_payouts', new URL('../../../migrations/012_crypto_payouts.sql', import.meta.url)],
  ['013_crypto_withdrawal_limits', new URL('../../../migrations/013_crypto_withdrawal_limits.sql', import.meta.url)],
  ['014_runtime_schema', new URL('../../../migrations/014_runtime_schema.sql', import.meta.url)],
  ['015_withdrawal_otp_intent', new URL('../../../migrations/015_withdrawal_otp_intent.sql', import.meta.url)],
  ['016_customer_signup', new URL('../../../migrations/016_customer_signup.sql', import.meta.url)],
  ['017_customer_signup_verification', new URL('../../../migrations/017_customer_signup_verification.sql', import.meta.url)],
  ['018_customer_referrals', new URL('../../../migrations/018_customer_referrals.sql', import.meta.url)],
  ['019_secured_credit_requests', new URL('../../../migrations/019_secured_credit_requests.sql', import.meta.url)],
  ['020_six_character_referral_codes', new URL('../../../migrations/020_six_character_referral_codes.sql', import.meta.url)],
  ['021_shorten_existing_referral_codes', new URL('../../../migrations/021_shorten_existing_referral_codes.sql', import.meta.url)],
  ['022_trading_fee_groups', new URL('../../../migrations/022_trading_fee_groups.sql', import.meta.url)],
  ['023_secured_credit_wallets', new URL('../../../migrations/023_secured_credit_wallets.sql', import.meta.url)],
  ['024_customer_kyc', new URL('../../../migrations/024_customer_kyc.sql', import.meta.url)],
  ['025_kyc_identity_image', new URL('../../../migrations/025_kyc_identity_image.sql', import.meta.url)],
  ['026_account_policy', new URL('../../../migrations/026_account_policy.sql', import.meta.url)],
  ['027_vip_progression', new URL('../../../migrations/027_vip_progression.sql', import.meta.url)],
  ['028_authenticator', new URL('../../../migrations/028_authenticator.sql', import.meta.url)],
  ['029_level_zero_crypto_deposits', new URL('../../../migrations/029_level_zero_crypto_deposits.sql', import.meta.url)],
  ['030_cash', new URL('../../../migrations/030_cash.sql', import.meta.url)],
  ['031_cash_transfers', new URL('../../../migrations/031_cash_transfers.sql', import.meta.url)],
  ['032_cash_sales', new URL('../../../migrations/032_cash_sales.sql', import.meta.url)],
  ['033_warehouse_access', new URL('../../../migrations/033_warehouse_access.sql', import.meta.url)],
  ['034_multiple_roles', new URL('../../../migrations/034_multiple_roles.sql', import.meta.url)],
  ['035_cash_guests', new URL('../../../migrations/035_cash_guests.sql', import.meta.url)],
  ['036_jobs', new URL('../../../migrations/036_jobs.sql', import.meta.url)],
];
export async function migrateFinancialSchema(pool) {
  return withTransaction(pool, async c => {
    await c.query("SET LOCAL lock_timeout = '10s'");
    await c.query("SET LOCAL statement_timeout = '120s'");
    await c.query('SELECT pg_advisory_xact_lock(684921071)');
    await c.query('CREATE TABLE IF NOT EXISTS public.marketbot_api_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const [version, path] of migrations) {
      if ((await c.query('SELECT version FROM public.marketbot_api_migrations WHERE version=$1',[version])).rows.length) continue;
      await c.query(readFileSync(path,'utf8'));
      await c.query('INSERT INTO public.marketbot_api_migrations(version) VALUES($1)',[version]);
    }
  });
}
