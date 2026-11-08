// Read-only preflight: never derives addresses, reads wallet secrets, or moves funds.
import 'dotenv/config';
import { lstat } from 'node:fs/promises';
import { loadCryptoSettings } from './shared/infrastructure/blockchain/verifier.js';
import { rpc, nodeRequest, integer, requireChain } from './shared/infrastructure/blockchain/transport.js';
import { CRYPTO_ASSETS, CONFIRMATIONS } from './shared/infrastructure/blockchain/assets.js';
import { config } from './config.js';
import { createPool } from './shared/infrastructure/db.js';

const genesis = {
  BTC:'000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f',
  DOGE:'1a91e3dace36e2be3bf030a65679fe821aa1d6ef92e7c9902eb318182c355691',
};
async function checkNode(network,configuredNode) {
  const node={...configuredNode,deadlineAt:Date.now()+25000};
  if (['ERC20','BEP20'].includes(network)) {
    requireChain(integer(await rpc(node,'eth_chainId')) === (network === 'ERC20' ? 1 : 56));
    const finalized=await rpc(node,'eth_getBlockByNumber',['finalized',false]);
    requireChain(finalized?.hash && integer(finalized.number)>0);
    const tokens=CRYPTO_ASSETS.filter(a=>a.network===network&&a.contract);
    for (const token of tokens) {
      const code=await rpc(node,'eth_getCode',[token.contract,finalized.number]);
      requireChain(/^0x[0-9a-f]+$/i.test(code)&&code!=='0x0');
      const decimals=await rpc(node,'eth_call',[{to:token.contract,data:'0x313ce567'},finalized.number]);
      requireChain(/^0x[0-9a-f]+$/i.test(decimals)&&BigInt(decimals)===BigInt(token.decimals));
    }
    return {finalized_height:integer(finalized.number),token_contracts_checked:tokens.length};
  }
  if(network==='TRC20') {
    const first=await nodeRequest(node,'/wallet/getblockbynum',{num:0});
    requireChain(first.blockID==='00000000000000001ebf88508a03865c71d452e25f4d51194196a1d22b6653dc');
    const solid=await nodeRequest(node,'/walletsolidity/getnowblock',{});
    return {solidified_height:integer(solid.block_header?.raw_data?.number)};
  }
  if(network==='SOL') {
    requireChain(await rpc(node,'getGenesisHash')==='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d');
    return {finalized_slot:integer(await rpc(node,'getSlot',[{commitment:'finalized'}]))};
  }
  if(network==='XRP') {
    const server=await rpc(node,'server_info',[{}]);
    requireChain(integer(server.info?.network_id)===0);
    return {validated_ledger:integer(server.info?.validated_ledger?.seq)};
  }
  if(network==='ADA'&&node.api==='koios') {
    const [first]=await nodeRequest(node,'/genesis');
    requireChain(first.networkid==='Mainnet'&&integer(first.networkmagic)===764824073);
    const [tip]=await nodeRequest(node,'/tip');
    return {height:integer(tip.block_height??tip.block_no)};
  }
  if(network==='ADA') {
    const first=await nodeRequest(node,'/genesis');requireChain(integer(first.network_magic)===764824073);
    const tip=await nodeRequest(node,'/blocks/latest');return {height:integer(tip.height)};
  }
  if(node.api==='esplora') {
    const first=await nodeRequest(node,`/block/${genesis.BTC}`);requireChain(first.id===genesis.BTC&&integer(first.height)===0);
    return {height:integer(await nodeRequest(node,'/blocks/tip/height'))};
  }
  if(node.api==='blockcypher') {
    const first=await nodeRequest(node,'/blocks/0');requireChain(first.hash===genesis.DOGE);
    const tip=await nodeRequest(node,'');requireChain(tip.name==='DOGE.main');return {height:integer(tip.height)};
  }
  requireChain(await rpc(node,'getblockhash',[0])===genesis[network]);
  return {height:integer(await rpc(node,'getblockcount'))};
}

const settings=loadCryptoSettings(process.argv[2] || process.env.CRYPTO_CONFIG_FILE);
const report={checked_at:new Date().toISOString(),network:'mainnet',networks:{},wallet:{configured:!!settings.walletId,socket_configured:!!settings.socketPath,socket_ready:false,registered:false,enabled:false}};
const networks=Object.entries(settings.networks??{});
for(let index=0;index<networks.length;index+=2) {
  await Promise.all(networks.slice(index,index+2).map(async([network,value])=>{
    const nodes=await Promise.all(value.nodes.map(async node=>{
      const provider=new URL(node.url).origin;
      try{return {provider,api:node.api??'native',ok:true,...await checkNode(network,node)};}
      catch(error){return {provider,api:node.api??'native',ok:false,error:error.message};}
    }));
    report.networks[network]={min_confirmations:value.minConfirmations??CONFIRMATIONS[network],ok:nodes.every(node=>node.ok),nodes};
  }));
}
if(settings.socketPath) {
  try{report.wallet.socket_ready=(await lstat(settings.socketPath)).isSocket();}catch{}
}
if(settings.walletId) {
  const pool=createPool({...config.db,connectionTimeoutMillis:3000});
  try{
    const row=(await pool.query('SELECT enabled FROM public.marketbot_hd_wallets WHERE id=$1',[settings.walletId])).rows[0];
    report.wallet.registered=!!row;report.wallet.enabled=row?.enabled===true;
  }catch(error){report.wallet.database_check=error.code??'unavailable';}
  finally{await pool.end();}
}
console.log(JSON.stringify(report,null,2));
if(!networks.length||Object.values(report.networks).some(network=>!network.ok))process.exitCode=1;
