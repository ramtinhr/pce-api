import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cryptoAsset, unitsToAmount, amountToUnits, transactionId } from '../src/shared/infrastructure/blockchain/assets.js';
import { parseExactJson } from '../src/shared/infrastructure/blockchain/transport.js';
import { BlockchainVerifier } from '../src/shared/infrastructure/blockchain/verifier.js';
import { evm, tron, utxo, solana, xrp, cardano, tronHex } from '../src/shared/infrastructure/blockchain/adapters.js';

const txId='0x'+'a'.repeat(64),address='0x'+'b'.repeat(40),block='0x'+'c'.repeat(64);
const node={url:'https://node.example'}, topic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const stamp=Math.floor(Date.now()/1000);
function mockNodes(t,handler) {
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const body=options.body?JSON.parse(options.body):null;
    const result=await handler(new URL(url),body);
    const text=typeof result==='string'?result:JSON.stringify(result);
    return new Response(text,{status:200,headers:{'content-type':'application/json'}});
  });
}
function evmResponses(overrides={}) {
  const log={address:cryptoAsset('USDT','BEP20').contract,topics:[topic,'0x'+'0'.repeat(64),'0x'+address.slice(2).padStart(64,'0')],data:'0x'+(1000000000000000001n).toString(16).padStart(64,'0'),logIndex:'0x0',transactionHash:txId,blockHash:block,removed:false};
  return {eth_chainId:'0x38',eth_getTransactionReceipt:{transactionHash:txId,status:'0x1',blockNumber:'0x64',blockHash:block,logs:[log]},eth_getBlockByNumber:{hash:block,number:'0x64',timestamp:'0x'+stamp.toString(16)},eth_blockNumber:'0xc8',eth_getTransactionByHash:{hash:txId,blockHash:block,to:address,value:'0xde0b6b3a7640001'},...overrides};
}

test('exact blockchain amounts and strict identifiers',()=>{
  assert.equal(parseExactJson('{"value":1234567890123456789,"decimal":0.12345678,"text":"1234","ok":true}').value,'1234567890123456789');
  assert.equal(parseExactJson('{"decimal":0.12345678}').decimal,'0.12345678');
  assert.equal(unitsToAmount('1000000000000000001',18),'1.000000000000000001');
  assert.equal(unitsToAmount('10000000',6),'10');
  assert.equal(amountToUnits('1.000000000000000001',18),'1000000000000000001');
  assert.throws(()=>amountToUnits('0.0000001',6));
  assert.throws(()=>amountToUnits('1e10',18));
  assert.throws(()=>cryptoAsset('USDT','ERC20'));
  assert.throws(()=>transactionId('BEP20','https://attacker.example'));
});
test('EVM verifies contract, recipient, chain, receipt success and canonical finality',async t=>{
  const responses=evmResponses();
  mockNodes(t,(_url,body)=>({jsonrpc:'2.0',id:body.id,result:responses[body.method]}));
  const asset=cryptoAsset('USDT','BEP20');
  assert.equal((await evm(node,asset,txId,address,30)).transfers[0].units,'1000000000000000001');
  responses.eth_getTransactionReceipt.logs[0].address='0x'+'d'.repeat(40);
  assert.equal((await evm(node,asset,txId,address,30)).transfers.length,0);
  responses.eth_getTransactionReceipt.logs=evmResponses().eth_getTransactionReceipt.logs;
  assert.equal((await evm(node,asset,txId,'0x'+'e'.repeat(40),30)).transfers.length,0);
  responses.eth_getTransactionReceipt.status='0x0';
  await assert.rejects(evm(node,asset,txId,address,30),{statusCode:422});
  responses.eth_getTransactionReceipt.status='0x1';responses.eth_chainId='0x61';
  await assert.rejects(evm(node,asset,txId,address,30),{statusCode:422});
  responses.eth_chainId='0x38';responses.eth_blockNumber='0x65';
  await assert.rejects(evm(node,asset,txId,address,30),{statusCode:409});
  responses.eth_blockNumber='0xc8';responses.eth_getBlockByNumber.hash='0x'+'f'.repeat(64);
  await assert.rejects(evm(node,asset,txId,address,30),{statusCode:422});
});
test('two independent node results must agree before credit evidence is returned',async t=>{
  const responses=evmResponses();let disagree=false;
  mockNodes(t,(url,body)=>{
    let result=responses[body.method];
    if(disagree && url.hostname==='second.example' && body.method==='eth_getTransactionReceipt') result={...result,logs:[]};
    return {id:body.id,result};
  });
  const verifier=new BlockchainVerifier({networks:{BEP20:{nodes:[node,{url:'https://second.example'}]}}});
  assert.equal((await verifier.verify(cryptoAsset('USDT','BEP20'),txId,address)).amount,'1.000000000000000001');
  disagree=true;
  await assert.rejects(verifier.verify(cryptoAsset('USDT','BEP20'),txId,address),{statusCode:409});
  await assert.rejects(verifier.verify(cryptoAsset('BTC','BTC'),'a'.repeat(64),'recipient'),{statusCode:503});
});
test('Tron uses solidified receipts and exact contract Transfer logs; native TRX is distinct',async t=>{
  const id='a'.repeat(64),recipient='TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
  const recipientHex=tronHex(recipient);
  let contractType='TriggerSmartContract';
  mockNodes(t,(url)=>{
    if(url.pathname==='/wallet/getblockbynum') return {blockID:'00000000000000001ebf88508a03865c71d452e25f4d51194196a1d22b6653dc'};
    if(url.pathname.endsWith('/gettransactioninfobyid')) return {id,blockNumber:100,blockTimeStamp:stamp*1000,receipt:{result:'SUCCESS'},log:[{address:recipientHex.slice(2),topics:[topic.slice(2),'0'.repeat(64),recipientHex.slice(2).padStart(64,'0')],data:(1000001n).toString(16).padStart(64,'0')}]};
    if(url.pathname.endsWith('/gettransactionbyid')) return {txID:id,ret:[{contractRet:'SUCCESS'}],raw_data:{contract:[{type:contractType,parameter:{value:{to_address:recipientHex,amount:1000001}}}]}};
    if(url.pathname.endsWith('/getnowblock')) return {block_header:{raw_data:{number:200}}};
    return {blockID:'block',transactions:[{txID:id}]};
  });
  assert.equal((await tron(node,cryptoAsset('USDT','TRC20'),id,recipient,20)).transfers[0].units,'1000001');
  assert.equal((await tron(node,cryptoAsset('TRX','TRC20'),id,recipient,20)).transfers.length,0);
  contractType='TransferContract';
  assert.equal((await tron(node,cryptoAsset('TRX','TRC20'),id,recipient,20)).transfers[0].units,'1000001');
  assert.throws(()=>tronHex('T'.repeat(34)),{statusCode:422});
});
test('Bitcoin/Dogecoin credit only matching outputs, using exact decimal values',async t=>{
  const id='a'.repeat(64);let genesis='000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f';
  mockNodes(t,(_url,body)=>({result:{getblockhash:genesis,getrawtransaction:{txid:id,blockhash:'block',confirmations:100,vout:[{n:0,value:'1.00000001',scriptPubKey:{address:'mine'}},{n:1,value:'99',scriptPubKey:{address:'other'}}]},getblockheader:{hash:'block',time:stamp,confirmations:100}}[body.method]}));
  assert.deepEqual((await utxo(node,cryptoAsset('BTC','BTC'),id,'mine',6)).transfers,[{index:'output:0',units:'100000001'}]);
  genesis='1a91e3dace36e2be3bf030a65679fe821aa1d6ef92e7c9902eb318182c355691';
  assert.equal((await utxo(node,cryptoAsset('DOGE','DOGE'),id,'mine',60)).transfers.length,1);
});
test('SOL finalized system transfers and balance increase are required',async t=>{
  const id='a'.repeat(88);let err=null,after='9007199254740993';
  mockNodes(t,(_url,body)=>({result:body.method==='getGenesisHash'?'5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d':{slot:100,blockTime:stamp,meta:{err,preBalances:['0'],postBalances:[after],innerInstructions:[]},transaction:{signatures:[id],message:{accountKeys:[{pubkey:'mine'}],instructions:[{programId:'11111111111111111111111111111111',parsed:{type:'transfer',info:{destination:'mine',lamports:'9007199254740993'}}}]}}}}));
  assert.equal((await solana(node,cryptoAsset('SOL','SOL'),id,'mine')).transfers[0].units,'9007199254740993');
  after='1';await assert.rejects(solana(node,cryptoAsset('SOL','SOL'),id,'mine'),{statusCode:422});
  err={InstructionError:[0,'failed']};await assert.rejects(solana(node,cryptoAsset('SOL','SOL'),id,'mine'),{statusCode:422});
});
test('XRP partial payments use delivered_amount and require validated success and matching tag',async t=>{
  const id='A'.repeat(64);let validated=true;
  mockNodes(t,(_url,body)=>({result:{server_info:{info:{network_id:0}},tx:{hash:id,validated,ledger_index:100,tx_json:{TransactionType:'Payment',Destination:'mine',DestinationTag:123,Amount:'999999999999'},meta:{TransactionResult:'tesSUCCESS',delivered_amount:'1'}},ledger:{validated:true,ledger_hash:'ledger',ledger:{close_time:stamp-946684800}}}[body.method]}));
  assert.equal((await xrp(node,cryptoAsset('XRP','XRP'),id,'mine',1,'123')).transfers[0].units,'1');
  assert.equal((await xrp(node,cryptoAsset('XRP','XRP'),id,'mine',1,'124')).transfers.length,0);
  validated=false;await assert.rejects(xrp(node,cryptoAsset('XRP','XRP'),id,'mine',1,'123'),{statusCode:409});
});
test('Cardano checks mainnet, valid scripts and excludes collateral outputs and non-ADA tokens',async t=>{
  const id='a'.repeat(64);let valid=true;
  mockNodes(t,url=>{
    if(url.pathname==='/genesis') return {network_magic:764824073};
    if(url.pathname==='/blocks/block') return {hash:'block',confirmations:2161};
    if(url.pathname.endsWith('/utxos')) return {hash:id,outputs:[{address:'mine',output_index:0,amount:[{unit:'lovelace',quantity:'1000001'},{unit:'fake',quantity:'999999'}]},{address:'mine',output_index:1,collateral:true,amount:[{unit:'lovelace',quantity:'99999'}]}]};
    return {hash:id,block:'block',block_time:stamp,valid_contract:valid};
  });
  assert.deepEqual((await cardano(node,cryptoAsset('ADA','ADA'),id,'mine',2160)).transfers,[{index:'output:0',units:'1000001'}]);
  valid=false;await assert.rejects(cardano(node,cryptoAsset('ADA','ADA'),id,'mine',2160),{statusCode:422});
});

test('Esplora agrees on integer outputs and refuses orphaned blocks',async t=>{
  const {esplora}=await import('../src/shared/infrastructure/blockchain/publicAdapters.js');
  const genesis='000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f',id='a'.repeat(64);
  let canonical=true;
  mockNodes(t,url=>{
    if(url.pathname===`/block/${genesis}`)return {id:genesis,height:0};
    if(url.pathname===`/tx/${id}`)return {txid:id,vin:[{is_coinbase:false}],vout:[{scriptpubkey_address:'mine',value:'9007199254740993'}],status:{confirmed:true,block_hash:'block',block_height:100}};
    if(url.pathname==='/block/block/status')return {in_best_chain:canonical};
    if(url.pathname==='/blocks/tip/height')return 110;
    return {id:'block',height:100,timestamp:stamp};
  });
  assert.deepEqual((await esplora(node,cryptoAsset('BTC','BTC'),id,'mine',6)).transfers,[{index:'output:0',units:'9007199254740993'}]);
  canonical=false;await assert.rejects(esplora(node,cryptoAsset('BTC','BTC'),id,'mine',6),{statusCode:422});
});
test('BlockCypher requires the Dogecoin chain, exact complete outputs and no double spend',async t=>{
  const {blockcypher}=await import('../src/shared/infrastructure/blockchain/publicAdapters.js');
  const id='a'.repeat(64);let double=false,truncated=false;
  mockNodes(t,url=>{
    if(url.pathname==='/blocks/0')return {hash:'1a91e3dace36e2be3bf030a65679fe821aa1d6ef92e7c9902eb318182c355691',height:0};
    if(url.pathname===`/txs/${id}`)return {hash:id,double_spend:double,block_hash:'block',block_height:100,confirmations:61,inputs:[{prev_hash:'b'.repeat(64)}],vout_sz:truncated?2:1,outputs:[{addresses:['mine'],value:'100000001'}]};
    if(url.pathname==='/blocks/100')return {hash:'block',height:100,time:new Date(stamp*1000).toISOString()};
    return {name:'DOGE.main',height:160};
  });
  assert.deepEqual((await blockcypher(node,cryptoAsset('DOGE','DOGE'),id,'mine',60)).transfers,[{index:'output:0',units:'100000001'}]);
  double=true;await assert.rejects(blockcypher(node,cryptoAsset('DOGE','DOGE'),id,'mine',60),{statusCode:422});
  double=false;truncated=true;await assert.rejects(blockcypher(node,cryptoAsset('DOGE','DOGE'),id,'mine',60),{statusCode:422});
});
test('Koios checks script validity, canonical membership and ignores collateral returns',async t=>{
  const {koios}=await import('../src/shared/infrastructure/blockchain/publicAdapters.js');
  const id='a'.repeat(64);let valid=true,member=true;
  mockNodes(t,url=>{
    if(url.pathname==='/genesis')return [{networkid:'Mainnet',networkmagic:'764824073'}];
    if(url.pathname==='/tx_info')return [{tx_hash:id,block_hash:'block',block_height:100,tx_timestamp:stamp,plutus_contracts:[{valid_contract:valid}],outputs:[{tx_hash:id,tx_index:0,payment_addr:{bech32:'mine'},value:'1000001'}],collateral_output:{tx_index:1,payment_addr:{bech32:'mine'},value:'999999999'}}];
    if(url.pathname==='/block_info')return [{hash:'block',block_height:100,block_time:stamp,num_confirmations:2161}];
    return member?[{tx_hash:id,block_hash:'block'}]:[];
  });
  assert.deepEqual((await koios(node,cryptoAsset('ADA','ADA'),id,'mine',2160)).transfers,[{index:'output:0',units:'1000001'}]);
  valid=false;await assert.rejects(koios(node,cryptoAsset('ADA','ADA'),id,'mine',2160),{statusCode:422});
  valid=true;member=false;await assert.rejects(koios(node,cryptoAsset('ADA','ADA'),id,'mine',2160),{statusCode:422});
});

test('public profile config has two distinct HTTPS providers for every supported network',async()=>{
  const {loadCryptoSettings}=await import('../src/shared/infrastructure/blockchain/verifier.js');
  const settings=loadCryptoSettings(new URL('../config/crypto.public-mainnet.json',import.meta.url));
  assert.deepEqual(Object.keys(settings.networks).sort(),['ADA','BEP20','BTC','DOGE','ERC20','SOL','TRC20','XRP']);
  for(const config of Object.values(settings.networks)){
    assert.equal(config.nodes.length,2);
    assert.notEqual(new URL(config.nodes[0].url).hostname,new URL(config.nodes[1].url).hostname);
    assert.ok(config.nodes.every(n=>n.url.startsWith('https:')&&!n.url.includes('.example')));
  }
  const {mkdtemp,writeFile,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');const {join}=await import('node:path');
  const dir=await mkdtemp(join(tmpdir(),'marketbot-crypto-config-'));
  try{
    const file=join(dir,'config.json');
    for(const entry of [
      {minConfirmations:1,nodes:[node,{url:'https://second.example'}]},
      {minConfirmations:30,nodes:[node,{url:'https://node.example/other'}]},
      {minConfirmations:30,nodes:[{url:'http://remote.example'},node]},
      {minConfirmations:30,nodes:[{url:'https://first.example',api:'unknown'},node]},
      {minConfirmations:30,nodes:[{...node,minRequestIntervalMs:-1},{url:'https://second.example'}]},
    ]){
      await writeFile(file,JSON.stringify({networks:{BEP20:entry}}));
      assert.throws(()=>loadCryptoSettings(file));
    }
  }finally{await rm(dir,{recursive:true,force:true});}
});
test('provider output order does not change the economic transfer evidence',async t=>{
  const responses=evmResponses();
  const first=responses.eth_getTransactionReceipt.logs[0];
  const second={...first,logIndex:'0x1'};
  mockNodes(t,(url,body)=>{
    let result=responses[body.method];
    if(body.method==='eth_getTransactionReceipt')result={...result,logs:url.hostname==='second.example'?[second,first]:[first,second]};
    return {result};
  });
  const verifier=new BlockchainVerifier({networks:{BEP20:{nodes:[node,{url:'https://second.example'}]}}});
  const evidence=await verifier.verify(cryptoAsset('USDT','BEP20'),txId,address);
  assert.equal(evidence.amount,'2.000000000000000002');
  assert.deepEqual(evidence.transfers.map(t=>t.index),['log:0','log:1']);
});
