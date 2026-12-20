import https from 'node:https';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
const intents = new Map();
const sms = [];
const transactions = new Map();
let blockTime = Math.floor(Date.now()/1000);
const server=https.createServer({key: readFileSync('/tls/key.pem'), cert: readFileSync('/tls/cert.pem')}, async (req, res) => {
  let size = 0; const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) { res.writeHead(413).end(); return; }
    chunks.push(chunk);
  }
  let body;
  try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}; }
  catch { res.writeHead(400).end(); return; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {res.writeHead(400).end();return;}
  let status = 200, data;
  if (req.url === '/health') data = {ok: true, synthetic: true};
  else if (req.url === '/v1/send/verify' && req.method === 'POST') {
    sms.push(body);
    console.log(JSON.stringify({synthetic_sms: body}));
    data = {status: 1, data: {messageId: sms.length}};
  } else if (req.url === '/lab/sms') data = sms;
  else if (req.url?.startsWith('/lab/payment/') && req.method === 'POST') {
    const intent = intents.get(req.url.split('/').at(-1));
    if (!intent || !['succeeded','pending','failed','cancelled'].includes(body.status)) {status=400;data={error:'invalid_simulation'};}
    else {intent.status=body.status;data=intent;}
  } else if (req.url === '/lab/utxo' && req.method === 'POST') {
    if (!/^[a-f0-9]{64}$/.test(body.txid ?? '') || typeof body.address!=='string' || !/^\d+(?:\.\d{1,8})?$/.test(body.value ?? '')) {status=400;data={error:'invalid_simulation'};}
    else {blockTime=Math.floor(Date.now()/1000);transactions.set(body.txid,body);data={ok:true};}
  }
  else if (req.url === '/api/v1/payment-intents' && req.method === 'POST') {
    const id = randomUUID();
    data = {id, amount: body.amount, currency: 'IRR', method: body.method, status: 'pending', paymentUrl: `https://lab.invalid/checkout/${id}`};
    intents.set(id, data);
  } else if (req.url?.startsWith('/api/v1/payment-intents/')) {
    const parts = req.url.split('/'); data = intents.get(parts[4]);
    if (!data) {status = 404; data = {error: 'unknown_intent'};}
    // Confirmation does not pay automatically. Tests can exercise pending state.
  } else if (body.method === 'getblockhash') data = {result: '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f', id: body.id, error: null};
  else if (body.method === 'getrawtransaction') {
    const tx=transactions.get(body.params?.[0]);
    data=tx?{result:{txid:tx.txid,blockhash:'b'.repeat(64),confirmations:12,vin:[{txid:'c'.repeat(64),vout:0}],vout:[{n:0,value:tx.value,scriptPubKey:{address:tx.address}}]},error:null,id:body.id}:{result:null,error:{code:-5,message:'No synthetic transaction configured'},id:body.id};
  } else if (body.method === 'getblockheader') data={result:{hash:'b'.repeat(64),confirmations:12,time:blockTime},error:null,id:body.id};
  else { status = 404; data = {error: 'unsupported_mock_operation'}; }
  res.writeHead(status, {'Content-Type':'application/json'}).end(JSON.stringify(data));
}).listen(8443, '0.0.0.0', () => console.log('Synthetic SMS/payment/RPC service ready'));
for (const signal of ['SIGTERM','SIGINT']) process.on(signal,()=>{server.close(()=>process.exit(0));server.closeAllConnections();});
