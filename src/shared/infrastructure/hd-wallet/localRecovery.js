// Development-only recovery helpers. Never import into public API handlers.
import { open } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { scryptSync } from 'node:crypto';
import { decryptWalletSecret } from './hdWalletSecrets.js';

export async function readLocalPrivateJson(path) {
  const file=await open(path,fsConstants.O_RDONLY|fsConstants.O_NOFOLLOW);
  try{
    const stat=await file.stat();
    if(!stat.isFile()||stat.uid!==process.getuid()||(stat.mode&0o077)||stat.size>32768)throw new Error('Wallet files must be private regular files owned by this user');
    return JSON.parse(await file.readFile('utf8'));
  }finally{await file.close();}
}
export function recoverLocalWallet(recovery,password,walletId) {
  const params=recovery?.kdf;
  if(recovery?.format!=='marketbot-local-wallet-v1'||params?.name!=='scrypt'||params.N!==131072||params.r!==8||params.p!==1||typeof params.salt!=='string')throw new Error('Unsupported local recovery format');
  const salt=Buffer.from(params.salt,'base64');
  if(salt.length!==32||salt.toString('base64')!==params.salt)throw new Error('Invalid recovery salt');
  let key;
  try{
    key=scryptSync(password,salt,32,{N:131072,r:8,p:1,maxmem:256*1024*1024});
    const secret=JSON.parse(decryptWalletSecret(recovery.envelope,key,{walletId,keyId:'local-password-v1'}));
    if(typeof secret.mnemonic!=='string'||typeof secret.passphrase!=='string')throw new Error('Invalid recovery payload');
    return secret;
  }finally{key?.fill(0);}
}
