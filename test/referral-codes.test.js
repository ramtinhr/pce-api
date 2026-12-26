import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exchangeDb } from './pglite.js';
import { migrateFinancialSchema } from '../src/shared/infrastructure/migrations.js';
import { readFileSync } from 'node:fs';

test('shortening existing referrals preserves IDs and signup attribution', async (t) => {
  const pg = await exchangeDb();
  t.after(() => pg.end());
  const { rows: [owner] } = await pg.query(
    "INSERT INTO exchange.users(username,display_name) VALUES('owner','Owner') RETURNING id",
  );
  const { rows: [referral] } = await pg.query(
    "UPDATE public.marketbot_referral_codes SET code=repeat('A',32) WHERE owner_id=$1 RETURNING id", [owner.id],
  );
  await pg.query(
    "INSERT INTO exchange.users(username,display_name,referred_by_code_id) VALUES('invitee','Invitee',$1)", [referral.id],
  );
  const sql = readFileSync(new URL('../migrations/021_shorten_existing_referral_codes.sql', import.meta.url), 'utf8');
  await pg.query('BEGIN');
  await pg.query(sql);
  await pg.query('COMMIT');
  const { rows: [updated] } = await pg.query('SELECT id,code FROM public.marketbot_referral_codes WHERE id=$1', [referral.id]);
  assert.equal(updated.id, referral.id);
  assert.match(updated.code, /^[A-Z0-9]{6}$/);
  const { rows: [invitee] } = await pg.query("SELECT referred_by_code_id FROM exchange.users WHERE username='invitee'");
  assert.equal(invitee.referred_by_code_id, referral.id);
  await pg.query('BEGIN');
  await pg.query(sql);
  await pg.query('COMMIT');
  const { rows: [again] } = await pg.query('SELECT code FROM public.marketbot_referral_codes WHERE id=$1', [referral.id]);
  assert.equal(again.code, updated.code);
});

test('six-character referral migration preserves existing codes and generates unique new codes', async (t) => {
  const pg = await exchangeDb();
  t.after(() => pg.end());
  await pg.query(`ALTER TABLE public.marketbot_referral_codes
    ALTER COLUMN code SET DEFAULT upper(replace(gen_random_uuid()::text, '-', ''))`);
  const { rows: [owner] } = await pg.query(
    "INSERT INTO exchange.users(username,display_name) VALUES('existing','Existing') RETURNING id",
  );
  const { rows: [existing] } = await pg.query(
    'SELECT code FROM public.marketbot_referral_codes WHERE owner_id=$1', [owner.id],
  );
  assert.equal(existing.code.length, 32);
  await pg.query("DELETE FROM public.marketbot_api_migrations WHERE version='020_six_character_referral_codes'");
  await pg.query('DROP FUNCTION public.marketbot_generate_referral_code()');
  await migrateFinancialSchema(pg);
  await migrateFinancialSchema(pg);
  await pg.query(`INSERT INTO public.marketbot_referral_codes(owner_id,signup_goal)
    SELECT $1,5 FROM generate_series(1,50)`, [owner.id]);
  const { rows } = await pg.query('SELECT code FROM public.marketbot_referral_codes ORDER BY code');
  assert.equal(rows.length, 51);
  assert.ok(rows.some(({ code }) => code === existing.code));
  const generated = rows.filter(({ code }) => code !== existing.code).map(({ code }) => code);
  assert.equal(new Set(generated).size, 50);
  for (const code of generated) assert.match(code, /^[A-Z0-9]{6}$/);
});
