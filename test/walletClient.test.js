import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {walletProcessClient,walletProcessReachable} from '../src/shared/infrastructure/hd-wallet/walletClient.js';

test('wallet client handles inventory protocol, refusals, malformed replies and stopped service',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'wallet-client-'));
 t.after(()=>rm(directory,{recursive:true,force:true}));
 const socketPath=join(directory,'wallet.sock');
 let mode='success';
 const request={walletId:'production-test',network:'BTC',index:0};
 const response={...request,scheme:'trust-core-mainnet-v1',identityAddress:'identity',path:"m/84'/0'/0'/0/0",address:'public-address'};
 const server=http.createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;
  assert.equal(req.method,'POST');assert.equal(req.url,'/derive');assert.deepEqual(JSON.parse(body),request);
  if(mode==='refuse'){res.writeHead(503);res.end('{}');}
  else if(mode==='malformed')res.end('bad json');
  else res.end(JSON.stringify(response));
 });
 await new Promise(resolve=>server.listen(socketPath,resolve));
 t.after(()=>server.listening?new Promise(resolve=>server.close(resolve)):undefined);
 const client=walletProcessClient(socketPath);
 assert.equal(await walletProcessReachable(socketPath),true);
 assert.deepEqual(await client(request),response);
 mode='refuse';await assert.rejects(client(request),/derivation failed/);
 mode='malformed';await assert.rejects(client(request),/derivation failed/);
 await new Promise(resolve=>server.close(resolve));
 assert.equal(await walletProcessReachable(socketPath),false);
 await assert.rejects(client(request),/unavailable/);
});
