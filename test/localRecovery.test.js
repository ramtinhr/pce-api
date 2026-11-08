import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { mkdtemp, writeFile, symlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { encryptWalletSecret } from '../src/shared/infrastructure/hd-wallet/hdWalletSecrets.js';
import { readLocalPrivateJson, recoverLocalWallet } from '../src/shared/infrastructure/hd-wallet/localRecovery.js';

test('local recovery unlocks the existing envelope and refuses wrong passwords, wallet IDs and KDFs',()=>{
  const password='test-only-password-not-used-with-funds',salt=Buffer.alloc(32,1),walletId='local-test-wallet';
  const secret={mnemonic:'public test fixture',passphrase:''};
  const key=scryptSync(password,salt,32,{N:131072,r:8,p:1,maxmem:256*1024*1024});
  const envelope=encryptWalletSecret(JSON.stringify(secret),key,{walletId,keyId:'local-password-v1'});key.fill(0);
  const recovery={format:'marketbot-local-wallet-v1',kdf:{name:'scrypt',N:131072,r:8,p:1,salt:salt.toString('base64')},envelope};
  assert.deepEqual(recoverLocalWallet(recovery,password,walletId),secret);
  assert.throws(()=>recoverLocalWallet(recovery,'incorrect',walletId),/authentication failed/);
  assert.throws(()=>recoverLocalWallet(recovery,password,'other-wallet'),/authentication failed/);
  assert.throws(()=>recoverLocalWallet({...recovery,kdf:{...recovery.kdf,N:2**30}},password,walletId),/Unsupported/);
});
test('local recovery files cannot be symlinks or readable by other users',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'wallet-recovery-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'wallet.json');await writeFile(file,'{"test":true}',{mode:0o600});
  assert.deepEqual(await readLocalPrivateJson(file),{test:true});
  const link=join(dir,'link.json');await symlink(file,link);await assert.rejects(readLocalPrivateJson(link));
  const publicFile=join(dir,'public.json');await writeFile(publicFile,'{}',{mode:0o644});await assert.rejects(readLocalPrivateJson(publicFile),/private regular files/);
});
test('activation refuses noninteractive invocation before reading or changing wallet state',()=>{
  const result=spawnSync(process.execPath,['src/activate-local-wallet.js'],{cwd:new URL('..',import.meta.url),encoding:'utf8',env:{...process.env,CRYPTO_CONFIG_FILE:'/nonexistent-test-config'}});
  assert.equal(result.status,1);assert.match(result.stderr,/own interactive terminal/);
  assert.doesNotMatch(result.stderr,/ENOENT|mnemonic|scrypt/);
});

test('replacement requires an interactive terminal before creating wallets or modifying configuration',()=>{
  const result=spawnSync(process.execPath,['src/replace-local-wallet.js'],{cwd:new URL('..',import.meta.url),encoding:'utf8',env:{...process.env,CRYPTO_CONFIG_FILE:'/nonexistent-test-config'}});
  assert.equal(result.status,1);assert.match(result.stderr,/own interactive terminal/);
  assert.doesNotMatch(result.stderr,/ENOENT|mnemonic|scrypt/);
});
