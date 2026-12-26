import assert from 'node:assert/strict';
import {test} from 'node:test';
import {buildApp} from '../src/app.js';
import {exchangeDb} from './pglite.js';
import {ALLOW_ALL} from './allowAll.js';

test('customer management scopes history, preserves decimals and atomically audits profile and bank edits',async()=>{
  const pg=await exchangeDb();
  const app=await buildApp({pg,redis:{},logger:false,auth:ALLOW_ALL});
  try {
    const call=async(method,path,payload)=>{
      const res=await app.inject({method,headers:{'x-marketbot-intent':'backoffice-operation'},url:`/backoffice/v1${path}`,payload});
      return {status:res.statusCode,body:res.statusCode===204?null:res.json()};
    };
    const a=(await call('POST','/users',{username:'customer_a',display_name:'Customer A'})).body.user;
    const b=(await call('POST','/users',{username:'customer_b',display_name:'Customer B'})).body.user;
    const changed=await call('PATCH',`/users/${a.id}`,{display_name:'Updated A',note:'Support note'});
    assert.equal(changed.status,200);
    const history=await call('GET',`/users/${a.id}/history?type=audit`);
    assert.equal(history.body.records.length,1);
    assert.equal(history.body.records[0].before_record.display_name,'Customer A');
    assert.equal(history.body.records[0].after_record.display_name,'Updated A');
    assert.match(history.body.records[0].actor,/^admin:/);
    assert.equal((await call('GET',`/users/${b.id}/history?type=audit`)).body.records.length,0);
    assert.equal((await call('GET',`/users/${a.id}/history?type=constructor`)).status,400);
    assert.equal((await call('GET',`/users/${a.id}/history?type=unknown`)).status,400);
    const bank=(await call('POST',`/users/${a.id}/bank-accounts`,{label:'Main',holder_name:'Customer A',iban:'IR820540102680020817909002'})).body.account;
    assert.ok(bank?.id);
    assert.equal((await call('PATCH',`/users/${b.id}/bank-accounts/${bank.id}`,{label:'Other',holder_name:'Other',iban:bank.iban})).status,404);
    assert.equal((await call('PATCH',`/users/${a.id}/bank-accounts/${bank.id}`,{label:'Updated',holder_name:'Customer A',iban:bank.iban})).status,200);
    assert.equal((await call('DELETE',`/users/${a.id}/bank-accounts/${bank.id}`)).status,204);
    const banks=(await call('GET',`/users/${a.id}/bank-accounts`)).body.accounts;
    assert.equal(banks.length,0);
    assert.equal((await call('GET',`/users/${a.id}/history?type=audit&limit=2`)).body.next_offset,2);
    const actions=(await call('GET',`/users/${a.id}/history?type=audit`)).body.records.map(r=>r.action);
    assert.deepEqual(actions,['bank.archived','bank.updated','bank.added','profile.updated']);
    await pg.query("UPDATE public.marketbot_account_rules SET enabled=true WHERE scope='kyc' AND tier='0' AND operation='deposit' AND asset='IRT'");
    await pg.query("INSERT INTO public.marketbot_payments(id,user_id,provider,amount,request_key,return_url) VALUES(gen_random_uuid(),$1,'test',123456789012345,'test','https://example.test')",[a.id]);
    const payments=(await call('GET',`/users/${a.id}/history?type=payments`)).body.records;
    assert.equal(payments[0].amount,'123456789012345');
    assert.equal(payments[0].request_key,undefined);
    assert.equal((await call('GET',`/users/${b.id}/history?type=payments`)).body.records.length,0);
    for(const type of ['orders','trades','deposits','withdrawals','p2p','offers']) assert.equal((await call('GET',`/users/${a.id}/history?type=${type}`)).status,200,type);
    // The profile update rolls back if its audit cannot be stored.
    await pg.query("ALTER TABLE public.marketbot_customer_audit ADD CONSTRAINT audit_failure CHECK(action <> 'profile.updated') NOT VALID");
    assert.equal((await call('PATCH',`/users/${a.id}`,{display_name:'Must roll back'})).status,500);
    assert.equal((await call('GET',`/users/${a.id}`)).body.user.display_name,'Updated A');
  } finally {await app.close();await pg.end();}
});
