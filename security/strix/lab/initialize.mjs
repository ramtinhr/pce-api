import { readFileSync, writeFileSync, mkdirSync, chmodSync, chownSync, existsSync, unlinkSync } from 'node:fs';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import https from 'node:https';
import pg from 'pg';
import { migrateFinancialSchema } from '../../../src/shared/infrastructure/migrations.js';
import { hashPassword } from '../../../src/backoffice/services/auth.js';
const pool = new pg.Pool({host: 'postgres', user: 'lab_operator', database: 'strix_lab', password: process.env.POSTGRES_PASSWORD});
const identity = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu';
const ca = readFileSync('/vault-ca.pem');
const request = (path, body, token = process.env.VAULT_DEV_ROOT_TOKEN_ID) => new Promise((resolve,reject) => {
  const req = https.request(`https://vault:8200/v1/${path}`, {method:body===undefined?'GET':'POST',ca,headers:{'X-Vault-Token':token,'Content-Type':'application/json'}}, res => {
    let text=''; res.on('data', chunk=>text+=chunk); res.on('end',()=>res.statusCode>=200&&res.statusCode<300?resolve(text?JSON.parse(text):{}):reject(new Error(`Vault bootstrap HTTP ${res.statusCode}`)));
  }); req.on('error',reject); req.setTimeout(5000,()=>req.destroy(new Error('Vault bootstrap timeout'))); req.end(body===undefined?undefined:JSON.stringify(body));
});
try {
  if (!existsSync('/labstate/accounts.json')) {
  await pool.query(readFileSync('test/fixtures/exchange-schema.sql','utf8'));
  await migrateFinancialSchema(pool);
  const runtimePassword = process.env.DB_PASSWORD;
  if (!/^[a-f0-9]{64}$/.test(runtimePassword)) throw new Error('Invalid generated runtime password');
  await pool.query(`CREATE ROLE marketbot_api_runtime LOGIN PASSWORD '${runtimePassword}'`);
  await pool.query(readFileSync('migrations/runtime-grants.sql','utf8'));
  const adminPassword = randomBytes(24).toString('hex');
  await pool.query('INSERT INTO dashboard_admins(username,password_hash) VALUES($1,$2)', ['lab-admin',await hashPassword(adminPassword)]);
  const accounts=[];
  for (const name of ['alice','bob']) {
    const id=randomUUID(), token=randomBytes(32).toString('hex'),phone=name==='alice'?'+989100000001':'+989100000002';
    await pool.query("INSERT INTO exchange.users(id,username,display_name,phone,is_demo) VALUES($1,$2,$2,$3,true)",[id,`lab-${name}`,phone]);
    await pool.query("INSERT INTO marketbot_customer_sessions(token_hash,phone,user_id,expires_at) VALUES($1,$2,$3,now()+interval '24 hours')",[createHash('sha256').update(token).digest('hex'),phone,id]);
    accounts.push({name,id,phone,token});
  }
  await pool.query("INSERT INTO marketbot_hd_wallets(id,scheme,identity_address,enabled) VALUES('strix-public-test','trust-core-mainnet-v1',$1,true)",[identity]);
  writeFileSync('/labstate/accounts.json',JSON.stringify({admin:{username:'lab-admin',password:adminPassword},customers:accounts},null,2),{mode:0o600});
  chownSync('/labstate/accounts.json',Number(process.env.LAB_UID ?? 1000),Number(process.env.LAB_GID ?? 1000));
  }
  const testAccounts=JSON.parse(readFileSync('/labstate/accounts.json','utf8'));
  for (const customer of testAccounts.customers) {
    await pool.query("INSERT INTO marketbot_customer_sessions(token_hash,phone,user_id,expires_at) VALUES($1,$2,$3,now()+interval '24 hours') ON CONFLICT(token_hash) DO UPDATE SET expires_at=excluded.expires_at",[createHash('sha256').update(customer.token).digest('hex'),customer.phone,customer.id]);
  }
  let provisioned = false;
  try { await request('secret/data/strix-public-test'); provisioned = true; } catch {}
  if (!provisioned) await request('secret/data/strix-public-test', {options:{cas:0},data:{walletId:'strix-public-test',scheme:'trust-core-mainnet-v1',identityAddress:identity,mnemonic:'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',passphrase:''}});
  await request('sys/policies/acl/lab-wallet-read',{policy:'path "secret/data/strix-public-test" { capabilities = ["read"] }'});
  const authMethods = await request('sys/auth');
  if (!authMethods.data?.['approle/'] && !authMethods['approle/']) await request('sys/auth/approle',{type:'approle'});
  await request('auth/approle/role/lab-wallet',{token_policies:['lab-wallet-read'],token_ttl:'24h',token_max_ttl:'24h'});
  const role=(await request('auth/approle/role/lab-wallet/role-id')).data.role_id;
  const secret=(await request('auth/approle/role/lab-wallet/secret-id',{})).data.secret_id;
  const login=await request('auth/approle/login',{role_id:role,secret_id:secret});
  for (const dir of ['/labstate/wallet','/labstate/api','/wallet-socket']) {mkdirSync(dir,{recursive:true});chmodSync(dir,0o700);chownSync(dir,1000,1000);}
  try { unlinkSync('/wallet-socket/wallet.sock'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  writeFileSync('/labstate/wallet/token',login.auth.client_token,{mode:0o600});chownSync('/labstate/wallet/token',1000,1000);
  writeFileSync('/labstate/api/crypto.json',JSON.stringify({walletId:'strix-public-test',socketPath:'/wallet-socket/wallet.sock',networks:{BTC:{minConfirmations:6,nodes:[{url:'https://rpc-a:8443'},{url:'https://rpc-b:8443'}]}}}));chownSync('/labstate/api/crypto.json',1000,1000);
  console.log('Synthetic accounts, migrated database, runtime grants and least-privilege Vault wallet initialized.');
} finally {await pool.end();}
