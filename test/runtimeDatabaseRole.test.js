import { enrollCustomer } from './customerFactor.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { exchangeDb } from './pglite.js';
import { AuthStore } from '../src/backoffice/services/auth.js';
import { BankAccounts } from '../src/shared/services/bankAccounts.js';
import { Withdrawals } from '../src/backoffice/services/withdrawals.js';
import { CryptoFunding } from '../src/shared/services/cryptoFunding.js';
import { allocateHdAddress } from '../src/shared/infrastructure/hd-wallet/hdAddresses.js';
import { fixtureHdAddress } from './hdFixture.js';

test('restricted runtime supports readiness and withdrawals but cannot perform DDL or change wallet identity',async t=>{
  const pg=await exchangeDb();t.after(()=>pg.end());
  const user=randomUUID();
  await pg.query('INSERT INTO exchange.users(kyc_level,id,username,display_name) VALUES(2,$1,$2,$2)',[user,user]);
  await pg.query("INSERT INTO exchange.wallets(user_id,asset,available) VALUES($1,'USDT',1000)",[user]);
  await pg.query("INSERT INTO public.marketbot_hd_wallets(id,identity_address,enabled) VALUES('test-wallet','identity',true)");
  await pg.query('CREATE ROLE marketbot_api_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS');
  await pg.query(readFileSync(new URL('../migrations/runtime-grants.sql',import.meta.url),'utf8'));
  await pg.query('SET SESSION AUTHORIZATION marketbot_api_runtime');
  const auth=new AuthStore(pg,{bootstrap:{username:'runtime-admin',password:'a-long-test-password'}});
  await auth.ready();
  const login=await auth.login('runtime-admin','a-long-test-password');
  assert.ok(login.token);
  await auth.logout(login.token);
  await new BankAccounts(pg).ready();
  await new Withdrawals(pg).ready();
  const nextCode = await enrollCustomer(t, pg, user);
  const funding=new CryptoFunding(pg,{}, {verifier:{enabled:()=>true},validateAddress:async()=>true});
  const w=(await funding.withdraw(user,{authenticator_code:nextCode(),asset:'USDT',network:'BEP20',amount:'1',destination:'0x'+'a'.repeat(40)},randomUUID())).withdrawal;
  await funding.cancel(user,w.id,randomUUID());
  const allocation=await allocateHdAddress(pg,{walletId:'test-wallet',network:'BTC',ownerId:user},
    async({network,index})=>({...fixtureHdAddress({network,index}),walletId:'test-wallet',scheme:'trust-core-mainnet-v1',identityAddress:'identity'}));
  assert.equal(allocation.owner_id,user);
  // Row locking is permitted without allowing any registration mutations.
  assert.equal((await pg.query("SELECT id FROM public.marketbot_hd_wallets WHERE id='test-wallet' FOR UPDATE")).rows[0].id,'test-wallet');
  for(const sql of [
    'CREATE TABLE public.runtime_must_not_create(id int)',
    'ALTER TABLE public.marketbot_hd_addresses DISABLE TRIGGER ALL',
    "INSERT INTO public.marketbot_hd_wallets(id) VALUES('forbidden')",
    "UPDATE public.marketbot_hd_wallets SET enabled=false WHERE id='test-wallet'",
    "UPDATE public.marketbot_hd_wallets SET created_at=created_at WHERE id='test-wallet'",
    "DELETE FROM public.marketbot_hd_addresses",
    'DELETE FROM exchange.wallet_entries',
    'TRUNCATE exchange.wallets',
    'SET ROLE postgres',
  ])await assert.rejects(pg.query(sql),undefined,sql);
  await pg.query('RESET SESSION AUTHORIZATION');
  assert.equal((await pg.query("SELECT enabled FROM public.marketbot_hd_wallets WHERE id='test-wallet'")).rows[0].enabled,true);
});
