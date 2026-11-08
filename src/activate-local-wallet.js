// Run by the operator in a local interactive terminal; never from HTTP or CI.
import 'dotenv/config';
import { mkdir, lstat, open, rename, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { createPool, withTransaction } from './shared/infrastructure/db.js';
import { loadCryptoSettings } from './shared/infrastructure/blockchain/verifier.js';
import { HD_SCHEME, walletIdentity } from './shared/infrastructure/hd-wallet/hdNetworks.js';
import { readLocalPrivateJson, recoverLocalWallet } from './shared/infrastructure/hd-wallet/localRecovery.js';
import { startWalletProcess } from './shared/infrastructure/hd-wallet/hdWalletProcess.js';

async function input(prompt,hidden=false){
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw new Error('Run this command in your own interactive terminal');
  process.stdout.write(prompt);process.stdin.setRawMode(true);process.stdin.resume();
  return new Promise((resolve,reject)=>{
    let value='';
    const finish=error=>{process.off('SIGTERM',onSignal);process.stdin.off('data',onData);process.stdin.setRawMode(false);process.stdin.pause();process.stdout.write('\n');error?reject(error):resolve(value);};
    const onSignal=()=>finish(new Error('Cancelled'));
    process.once('SIGTERM',onSignal);
    const onData=chunk=>{
      for(const character of chunk.toString('utf8')){
        if(character==='\u0003')return finish(new Error('Cancelled'));
        if(character==='\r'||character==='\n')return finish();
        if(character==='\u007f'||character==='\b'){value=value.slice(0,-1);if(!hidden)process.stdout.write('\b \b');}
        else if(character>=' '&&value.length<1024){value+=character;if(!hidden)process.stdout.write(character);}
      }
    };process.stdin.on('data',onData);
  });
}
async function saveSettings(path,settings){
  const temp=join(dirname(path),`.wallet-settings-${randomUUID()}`);
  const file=await open(temp,'wx',0o600);
  try{await file.writeFile(JSON.stringify(settings,null,2)+'\n');await file.sync();await file.close();await rename(temp,path);}
  catch(error){await file.close().catch(()=>{});await unlink(temp).catch(()=>{});throw error;}
}
let pool,server,secret;
try{
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw new Error('Run this command in your own interactive terminal');
  if(process.env.NODE_ENV==='production')throw new Error('Use the isolated wallet deployment for production; this launcher is local development only');
  const path=process.env.CRYPTO_CONFIG_FILE;
  if(!path||!path.startsWith('/'))throw new Error('Set CRYPTO_CONFIG_FILE to the existing absolute configuration path');
  const settings=loadCryptoSettings(path);
  const directory=resolve(process.argv[2]||settings.localWalletDirectory||'local-wallet');
  const metadata=await readLocalPrivateJson(join(directory,'addresses.json'));
  const recovery=await readLocalPrivateJson(join(directory,'recovery.encrypted.json'));
  walletIdentity(metadata.walletId);
  if(metadata.scheme!==HD_SCHEME||settings.walletId!==metadata.walletId)throw new Error('Configuration and recovery wallet IDs do not match');
  const identity=metadata.addresses?.find(a=>a.network==='BTC'&&a.index===0)?.address;
  if(!identity)throw new Error('Existing wallet metadata has no BTC recovery identity');
  pool=createPool({...config.db,connectionTimeoutMillis:3000});
  const tables=(await pool.query("SELECT to_regclass('public.marketbot_hd_wallets') AS wallets")).rows[0];
  if(!tables.wallets)throw new Error('Run npm run migrate first');
  console.log('Activate the EXISTING local mainnet wallet. No new seed will be created.');
  console.log(`BTC recovery identity: ${identity}`);
  console.log('Confirm your encrypted recovery backup and this BTC address have been independently verified before enabling customer deposits.');
  if(await input('Type ENABLE to register this wallet for local testing: ')!=='ENABLE')throw new Error('Activation cancelled; no registration changed');
  secret=recoverLocalWallet(recovery,await input('Existing wallet encryption password (hidden): ',true),metadata.walletId);
  const socketPath=settings.socketPath||join(homedir(),'.config','marketbot','wallet-runtime',`wallet-${metadata.walletId.slice(-16)}.sock`);
  await mkdir(dirname(socketPath),{recursive:true,mode:0o700});
  const socketDirectory=await lstat(dirname(socketPath));
  if(!socketDirectory.isDirectory()||socketDirectory.isSymbolicLink()||socketDirectory.uid!==process.getuid()||(socketDirectory.mode&0o077))throw new Error('Wallet socket directory must be private and owned by this user');
  // Startup derives BTC index zero and compares it to the saved recovery identity.
  // Never unlink a pre-existing socket or replace another running wallet process.
  server=await startWalletProcess({socketPath,walletId:metadata.walletId,mnemonic:secret.mnemonic,passphrase:secret.passphrase,identityAddress:identity});
  const stop=()=>{server.close(()=>process.exit(0));server.closeAllConnections();setTimeout(()=>process.exit(1),5000).unref();};
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
  await withTransaction(pool,async c=>{
    await c.query("SET LOCAL lock_timeout = '5s'");
    await c.query(`INSERT INTO public.marketbot_hd_wallets(id,scheme,identity_address,enabled) VALUES($1,$2,$3,false) ON CONFLICT DO NOTHING`,[metadata.walletId,HD_SCHEME,identity]);
    const row=(await c.query('SELECT scheme,identity_address FROM public.marketbot_hd_wallets WHERE id=$1 FOR UPDATE',[metadata.walletId])).rows[0];
    if(row.scheme!==HD_SCHEME||(row.identity_address&&row.identity_address!==identity))throw new Error('Existing registration has a different wallet identity; nothing was replaced');
    await c.query('UPDATE public.marketbot_hd_wallets SET identity_address=$2,enabled=true WHERE id=$1',[metadata.walletId,identity]);
    await saveSettings(path,{...settings,socketPath});
  });
  await pool.end();pool=null;
  console.log('Existing wallet registered and derivation process ready.');
  console.log('Keep this terminal running. Restart the API in another terminal, then refresh the wallet UI.');
  console.log('Ctrl+C stops address generation. It does not delete your wallet or its backup.');
}catch(error){
  // Do not serialize exceptions or decrypted input. Only fixed/operator errors.
  const publicMessages = new Set([
    'Run this command in your own interactive terminal', 'Cancelled',
    'Use the isolated wallet deployment for production; this launcher is local development only',
    'Set CRYPTO_CONFIG_FILE to the existing absolute configuration path',
    'Wallet files must be private regular files owned by this user',
    'Unsupported local recovery format', 'Invalid recovery salt',
    'Configuration and recovery wallet IDs do not match', 'Existing wallet metadata has no BTC recovery identity',
    'Run npm run migrate first', 'Activation cancelled; no registration changed',
    'Wallet socket directory must be private and owned by this user', 'Wallet recovery identity mismatch',
    'Existing registration has a different wallet identity; nothing was replaced',
  ]);
  const safe=error.message==='Wallet secret authentication failed'?'Password or recovery file is invalid.':publicMessages.has(error.message)?error.message:'Could not unlock or start the existing wallet. Check private files, database access and socket availability.';
  console.error(`Wallet activation failed: ${safe}`);
  if(server)await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
  process.exitCode=1;
}finally{await pool?.end();secret=null;}
