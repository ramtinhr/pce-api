// Local provisioning only: never run through an HTTP route or CI.
import { initWasm } from '@trustwallet/wallet-core';
import { scryptSync, randomBytes } from 'node:crypto';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { deriveHdAddress } from './shared/infrastructure/hd-wallet/hdWallet.js';
import { encryptWalletSecret } from './shared/infrastructure/hd-wallet/hdWalletSecrets.js';

async function password(prompt) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('An interactive terminal is required');
  process.stdout.write(prompt);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return new Promise((resolve,reject) => {
    let value='';
    const finish = (error) => {
      process.stdin.off('data',onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write('\n');
      error ? reject(error) : resolve(value);
    };
    const onData = chunk => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\u0003') { finish(new Error('Cancelled')); return; }
        if (char === '\r' || char === '\n') { finish(); return; }
        if (char === '\u007f' || char === '\b') value=value.slice(0,-1);
        else if (char >= ' ' && value.length < 1024) value+=char;
      }
    };
    process.stdin.on('data',onData);
  });
}
let key, wallet, created=false;
const directory=resolve(process.argv[2] || 'local-wallet');
try {
  console.log('Creates a local mainnet wallet. This is a development utility, not production provisioning.');
  console.log('Keep the password and encrypted recovery file safe. Losing either can lose access to funds.');
  const first=await password('Encryption password (minimum 16 characters): ');
  if (first.length < 16) throw new Error('Use at least 16 characters');
  if (first !== await password('Repeat password: ')) throw new Error('Passwords do not match');
  const salt=randomBytes(32);
  key=scryptSync(first,salt,32,{N:131072,r:8,p:1,maxmem:256*1024*1024});
  const core=await initWasm();
  // Node CSPRNG supplies entropy rather than relying on WASM entropy generation.
  const entropy=randomBytes(32);
  try { wallet=core.HDWallet.createWithEntropy(entropy,''); } finally { entropy.fill(0); }
  const mnemonic=wallet.mnemonic();
  const walletId=`local-${randomBytes(16).toString('hex')}`;
  const envelope=encryptWalletSecret(JSON.stringify({mnemonic,passphrase:''}),key,{walletId,keyId:'local-password-v1'});
  const addresses=[];
  for(const network of ['BTC','DOGE','ERC20','BEP20','TRC20','SOL','XRP','ADA']) addresses.push(await deriveHdAddress({mnemonic,network,index:0}));
  await mkdir(directory,{mode:0o700});
  created=true;
  await writeFile(join(directory,'recovery.encrypted.json'),JSON.stringify({format:'marketbot-local-wallet-v1',kdf:{name:'scrypt',N:131072,r:8,p:1,salt:salt.toString('base64')},envelope},null,2)+'\n',{mode:0o600,flag:'wx'});
  await writeFile(join(directory,'addresses.json'),JSON.stringify({walletId,scheme:'trust-core-mainnet-v1',addresses},null,2)+'\n',{mode:0o600,flag:'wx'});
  console.log(`\nWallet saved in ${directory}`);
  for(const {network,address} of addresses) console.log(`${network}: ${address}`);
  console.log('\nBack up recovery.encrypted.json and keep the password separately. Never commit this directory.');
} catch(error) {
  if(created) await rm(directory,{recursive:true,force:true});
  console.error(error.code==='EEXIST' ? 'Destination already exists; choose a new directory.' : 'Wallet creation failed or cancelled. No usable wallet was saved.');
  process.exitCode=1;
} finally { key?.fill(0);wallet?.delete(); }
