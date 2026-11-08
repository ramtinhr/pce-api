// Operator-only local workflow for replacing an unused wallet whose password is lost.
import 'dotenv/config';
import { spawnSync } from 'node:child_process';
import { mkdir, lstat, open, rename, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { createPool } from './shared/infrastructure/db.js';
import { loadCryptoSettings } from './shared/infrastructure/blockchain/verifier.js';
import { readLocalPrivateJson } from './shared/infrastructure/hd-wallet/localRecovery.js';

let pool;
try{
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw new Error('Run this command in your own interactive terminal');
  if(process.env.NODE_ENV==='production')throw new Error('Wallet replacement is available only for local development');
  const settingsPath=process.env.CRYPTO_CONFIG_FILE;
  if(!settingsPath?.startsWith('/'))throw new Error('Set CRYPTO_CONFIG_FILE to the existing absolute configuration path');
  const settings=loadCryptoSettings(settingsPath);
  pool=createPool({...config.db,connectionTimeoutMillis:3000});
  const table=(await pool.query("SELECT to_regclass('public.marketbot_hd_wallets') AS wallets")).rows[0];
  if(!table.wallets)throw new Error('Run npm run migrate first');
  const state=(await pool.query(`SELECT
    EXISTS(SELECT 1 FROM public.marketbot_hd_wallets WHERE id=$1 AND enabled=true) AS enabled,
    EXISTS(SELECT 1 FROM public.marketbot_hd_addresses WHERE wallet_id=$1) AS assigned,
    EXISTS(SELECT 1 FROM public.marketbot_crypto_deposits WHERE wallet_id=$1) AS deposits`,[settings.walletId??''])).rows[0];
  if(state.enabled||state.assigned||state.deposits)throw new Error('The existing wallet is active or has customer history; automatic replacement is refused');
  await pool.end();pool=null;
  const parent=resolve('local-wallet');
  await mkdir(parent,{recursive:true,mode:0o700});
  const stat=await lstat(parent);
  if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==process.getuid()||(stat.mode&0o077))throw new Error('The local-wallet directory must be private and owned by you');
  const directory=join(parent,`replacement-${randomUUID()}`);
  console.log('The old wallet files will be kept. Choose and save a NEW encryption password for the fresh wallet.');
  const create=spawnSync(process.execPath,['--disable-sigusr1',fileURLToPath(new URL('./create-local-wallet.js',import.meta.url)),directory],{stdio:'inherit'});
  if(create.status!==0)throw new Error('Wallet creation did not finish; the current configuration is unchanged');
  const metadata=await readLocalPrivateJson(join(directory,'addresses.json'));
  const updated={...settings,walletId:metadata.walletId,localWalletDirectory:directory};
  // A process/socket for the old seed must never be reused for the new seed.
  delete updated.socketPath;
  const backup=join(dirname(settingsPath),`crypto.before-wallet-replacement-${randomUUID()}.json`);
  const archive=await open(backup,'wx',0o600);
  try{await archive.writeFile(JSON.stringify(settings,null,2)+'\n');await archive.sync();}finally{await archive.close();}
  const temp=join(dirname(settingsPath),`.crypto-replacement-${randomUUID()}`);
  const output=await open(temp,'wx',0o600);
  try{
    await output.writeFile(JSON.stringify(updated,null,2)+'\n');await output.sync();await output.close();await rename(temp,settingsPath);
  }catch(error){await output.close().catch(()=>{});await unlink(temp).catch(()=>{});throw error;}
  console.log(`Fresh wallet recovery saved in: ${directory}`);
  console.log('Blockchain node settings were preserved. Old wallet files and configuration backup were kept.');
  console.log('Next run: npm run wallet:activate:local');
  console.log('When prompted, enter the NEW password you just chose.');
}catch(error){
  const messages=new Set([
    'Run this command in your own interactive terminal','Wallet replacement is available only for local development',
    'Set CRYPTO_CONFIG_FILE to the existing absolute configuration path','Run npm run migrate first',
    'The existing wallet is active or has customer history; automatic replacement is refused',
    'The local-wallet directory must be private and owned by you',
    'Wallet creation did not finish; the current configuration is unchanged',
  ]);
  console.error(`Wallet replacement failed: ${messages.has(error.message)?error.message:'Check the database and private file permissions. Existing wallet files were preserved.'}`);
  process.exitCode=1;
}finally{await pool?.end();}
