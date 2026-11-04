import test from 'node:test';
import assert from 'node:assert/strict';
import { exchangeDb } from './pglite.js';
import { deriveHdAddress } from '../src/shared/infrastructure/hd-wallet/hdWallet.js';
import { allocateHdAddress } from '../src/shared/infrastructure/hd-wallet/hdAddresses.js';
test('HD allocation persists retries, separates owners and rolls back failures', async () => {
 const db = await exchangeDb();
 try {
  await db.query("INSERT INTO marketbot_hd_wallets(id,identity_address,enabled) VALUES('wallet','verified-identity',true)");
  let calls = 0;
  const derive = async ({network,index}) => { calls++; return {...await deriveHdAddress({mnemonic:'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',network,index}),walletId:'wallet',scheme:'trust-core-mainnet-v1',identityAddress:'verified-identity'}; };
  const input = {walletId:'wallet',network:'BTC',ownerId:'one'};
  const first = await allocateHdAddress(db,input,derive);
  assert.equal((await allocateHdAddress(db,input,derive)).address,first.address);
  assert.equal(calls,1);
  await assert.rejects(allocateHdAddress(db,{...input,ownerId:'two'},async () => { throw new Error('offline'); }));
  assert.equal((await allocateHdAddress(db,{...input,ownerId:'two'},derive)).child_index,1);
  await assert.rejects(allocateHdAddress(db,{...input,walletId:'missing'},derive));
  await assert.rejects(db.query("DELETE FROM marketbot_hd_addresses WHERE wallet_id='wallet'"));
  await assert.rejects(db.query("UPDATE marketbot_hd_wallets SET identity_address='changed' WHERE id='wallet'"));
  await assert.rejects(allocateHdAddress(db,{...input,ownerId:'three'},async () => ({...(await derive({network:'BTC',index:2})),identityAddress:'wrong-seed'})));
  await db.query("UPDATE marketbot_hd_wallets SET enabled=false WHERE id='wallet'");
  await assert.rejects(allocateHdAddress(db,input,derive));
 } finally { await db.end(); }
});
