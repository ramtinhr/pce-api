import { createHash } from 'node:crypto';
import { rpc, nodeRequest, integer, requireChain, pending } from './transport.js';
import { amountToUnits } from './assets.js';

const TRANSFER = 'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const lower = value => String(value ?? '').toLowerCase();
const hexAmount = value => { requireChain(/^0x[0-9a-f]+$/i.test(value)); return BigInt(value).toString(); };
const evmEqual = (a,b) => lower(a) === lower(b);
const hash = value => createHash('sha256').update(value).digest();
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function tronHex(address) {
  requireChain(typeof address === 'string' && address.length === 34);
  let n = 0n;
  for (const ch of address) { const digit = BASE58.indexOf(ch); requireChain(digit >= 0); n = n * 58n + BigInt(digit); }
  const bytes = Buffer.from(n.toString(16).padStart(50, '0'), 'hex');
  requireChain(bytes.length === 25 && bytes[0] === 0x41 && hash(hash(bytes.subarray(0,21))).subarray(0,4).equals(bytes.subarray(21)));
  return bytes.subarray(0,21).toString('hex');
}
function eventTransfers(logs, contract, recipient, evm = true) {
  const results = [];
  for (const [offset, log] of (logs ?? []).entries()) {
    if (lower(log.address).replace(/^0x/,'') !== contract.replace(/^0x/,'')) continue;
    if (log.topics?.length !== 3 || lower(log.topics[0]).replace(/^0x/,'') !== TRANSFER) continue;
    const topic = lower(log.topics[2]).replace(/^0x/,'');
    requireChain(/^[0-9a-f]{64}$/.test(topic));
    if (topic !== recipient.padStart(64,'0')) continue;
    requireChain(log.removed !== true && /^[0-9a-f]{64}$/.test(lower(log.data).replace(/^0x/,'')));
    const units = BigInt('0x' + log.data.replace(/^0x/,'')).toString();
    if (BigInt(units) > 0n) results.push({ index: evm ? `log:${integer(log.logIndex)}` : `log:${offset}`, units });
  }
  return results;
}
export async function evm(node, asset, txId, address, minimum) {
  requireChain(integer(await rpc(node,'eth_chainId')) === (asset.network === 'BEP20' ? 56 : 1));
  const receipt = await rpc(node,'eth_getTransactionReceipt',[txId]);
  if (!receipt?.blockNumber) pending();
  requireChain(evmEqual(receipt.transactionHash,txId) && integer(receipt.status) === 1);
  const block = await rpc(node,'eth_getBlockByNumber',[receipt.blockNumber,false]);
  requireChain(block && evmEqual(block.hash,receipt.blockHash) && integer(block.number) === integer(receipt.blockNumber));
  const height = integer(await rpc(node,'eth_blockNumber'));
  const confirmations = height - integer(receipt.blockNumber) + 1;
  if (confirmations < minimum) pending();
  const finalized = await rpc(node,'eth_getBlockByNumber',['finalized',false]);
  if (!finalized || integer(finalized.number) < integer(receipt.blockNumber)) pending();
  let transfers;
  if (asset.contract) {
    for (const log of receipt.logs ?? []) requireChain(evmEqual(log.transactionHash,txId) && evmEqual(log.blockHash,block.hash));
    transfers = eventTransfers(receipt.logs,asset.contract,address.slice(2).toLowerCase());
  } else {
    const tx = await rpc(node,'eth_getTransactionByHash',[txId]);
    requireChain(tx && evmEqual(tx.hash,txId) && evmEqual(tx.blockHash,block.hash));
    transfers = evmEqual(tx.to,address) && BigInt(hexAmount(tx.value)) > 0n ? [{ index:'native', units:hexAmount(tx.value) }] : [];
  }
  return { block_id: lower(block.hash), timestamp:integer(block.timestamp), confirmations, transfers };
}
export async function tron(node, asset, txId, address, minimum) {
  const genesis = await nodeRequest(node,'/wallet/getblockbynum',{num:0});
  requireChain(genesis.blockID === '00000000000000001ebf88508a03865c71d452e25f4d51194196a1d22b6653dc');
  const info = await nodeRequest(node,'/walletsolidity/gettransactioninfobyid',{value:txId});
  if (!info?.id || info.blockNumber === undefined) pending();
  const tx = await nodeRequest(node,'/walletsolidity/gettransactionbyid',{value:txId});
  requireChain(info.id === txId && tx.txID === txId && tx.ret?.[0]?.contractRet === 'SUCCESS' && (!info.receipt?.result || info.receipt.result === 'SUCCESS') && (!info.result || info.result === 'SUCESS' || info.result === 'SUCCESS'));
  const block = await nodeRequest(node,'/walletsolidity/getblockbynum',{num:integer(info.blockNumber)});
  requireChain(block.transactions?.some(t => t.txID === txId));
  const tip = await nodeRequest(node,'/walletsolidity/getnowblock',{});
  const confirmations = integer(tip.block_header?.raw_data?.number) - integer(info.blockNumber) + 1;
  if (confirmations < minimum) pending();
  let transfers;
  if (asset.contract) transfers = eventTransfers(info.log,tronHex(asset.contract).slice(2),tronHex(address).slice(2),false);
  else {
    requireChain(tx.raw_data?.contract?.length === 1);
    const contract = tx.raw_data.contract[0];
    const value = contract.parameter?.value;
    transfers = contract.type === 'TransferContract' && lower(value?.to_address) === tronHex(address) && /^\d+$/.test(value?.amount) && BigInt(value.amount) > 0n ? [{index:'native',units:String(value.amount)}] : [];
  }
  return {block_id:block.blockID,timestamp:Math.floor(integer(info.blockTimeStamp)/1000),confirmations,transfers};
}
export async function utxo(node, asset, txId, address, minimum) {
  const genesis = await rpc(node,'getblockhash',[0]);
  requireChain(genesis === (asset.network === 'BTC' ? '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f' : '1a91e3dace36e2be3bf030a65679fe821aa1d6ef92e7c9902eb318182c355691'));
  const tx = await rpc(node,'getrawtransaction',[txId,true]);
  if (!tx?.blockhash || integer(tx.confirmations ?? 0) < minimum) pending();
  requireChain(tx.txid === txId && !tx.vin?.some(input => input.coinbase !== undefined));
  const block = await rpc(node,'getblockheader',[tx.blockhash,true]);
  requireChain(block.hash === tx.blockhash);
  if (integer(block.confirmations) < minimum) pending();
  const transfers = [];
  for (const out of tx.vout ?? []) {
    const script = out.scriptPubKey;
    if (script?.address !== address && !(script?.addresses?.length === 1 && script.addresses[0] === address)) continue;
    if (/^0(?:\.0+)?$/.test(String(out.value))) continue;
    const units = amountToUnits(String(out.value),8);
    transfers.push({index:`output:${integer(out.n)}`,units});
  }
  return {block_id:block.hash,timestamp:integer(block.time),confirmations:Math.min(integer(tx.confirmations),integer(block.confirmations)),transfers};
}
export async function solana(node, _asset, txId, address) {
  requireChain(await rpc(node,'getGenesisHash') === '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d');
  const tx = await rpc(node,'getTransaction',[txId,{commitment:'finalized',encoding:'jsonParsed',maxSupportedTransactionVersion:0}]);
  if (!tx) pending();
  requireChain(tx.meta && tx.meta.err === null && tx.transaction?.signatures?.[0] === txId);
  const instructions = (tx.transaction.message.instructions ?? []).map((instruction,i) => ({instruction,index:`instruction:${i}`}));
  for (const inner of tx.meta.innerInstructions ?? []) for (const [i,instruction] of inner.instructions.entries()) instructions.push({instruction,index:`inner:${integer(inner.index)}:${i}`});
  const transfers = [];
  let received = 0n;
  for (const {instruction,index} of instructions) {
    const parsed = instruction.parsed;
    if (instruction.programId !== '11111111111111111111111111111111' || !['transfer','transferWithSeed'].includes(parsed?.type) || parsed.info?.destination !== address) continue;
    requireChain(/^\d+$/.test(parsed.info.lamports));
    const units = String(parsed.info.lamports);
    if (BigInt(units) > 0n) { received += BigInt(units); transfers.push({index,units}); }
  }
  const accountIndex = tx.transaction.message.accountKeys.findIndex(a => (a.pubkey ?? a) === address);
  if (transfers.length) {
    requireChain(accountIndex >= 0 && /^\d+$/.test(tx.meta.preBalances?.[accountIndex]) && /^\d+$/.test(tx.meta.postBalances?.[accountIndex]));
    // Fail closed if the destination spent any of this transfer in the same transaction.
    requireChain(BigInt(tx.meta.postBalances[accountIndex]) - BigInt(tx.meta.preBalances[accountIndex]) >= received);
  }
  return {block_id:`slot:${integer(tx.slot)}`,timestamp:integer(tx.blockTime),confirmations:1,transfers};
}
export async function xrp(node, _asset, txId, address, _minimum, tag) {
  const server = await rpc(node,'server_info',[{}]);
  requireChain(integer(server.info?.network_id) === 0);
  const result = await rpc(node,'tx',[{transaction:txId,binary:false,api_version:2}]);
  if (!result?.validated) pending();
  const tx = result.tx_json ?? result;
  requireChain(lower(result.hash ?? tx.hash) === lower(txId) && result.meta?.TransactionResult === 'tesSUCCESS');
  const ledger = await rpc(node,'ledger',[{ledger_index:integer(result.ledger_index),transactions:false}]);
  requireChain(ledger.validated === true && ledger.ledger_hash);
  const delivered = result.meta.delivered_amount;
  const tagMatches = tag === undefined || tag === null ? tx.DestinationTag === undefined : String(tx.DestinationTag) === String(tag);
  const transfers = tx.TransactionType === 'Payment' && tx.Destination === address && tagMatches && typeof delivered === 'string' && /^\d+$/.test(delivered) && BigInt(delivered) > 0n ? [{index:'payment',units:delivered}] : [];
  return {block_id:ledger.ledger_hash,timestamp:integer(ledger.ledger?.close_time)+946684800,confirmations:1,transfers};
}
// Blockfrost-compatible Cardano node/indexer API; headers may include project_id.
export async function cardano(node, _asset, txId, address, minimum) {
  const genesis = await nodeRequest(node,'/genesis');
  requireChain(integer(genesis.network_magic) === 764824073);
  const tx = await nodeRequest(node,`/txs/${txId}`);
  requireChain(tx.hash === txId && tx.valid_contract === true);
  const block = await nodeRequest(node,`/blocks/${tx.block}`);
  requireChain(block.hash === tx.block);
  const confirmations = integer(block.confirmations);
  if (confirmations < minimum) pending();
  const outputs = await nodeRequest(node,`/txs/${txId}/utxos`);
  requireChain(outputs.hash === txId);
  const transfers = [];
  for (const output of outputs.outputs ?? []) {
    if (output.address !== address || output.collateral === true) continue;
    const lovelace = output.amount?.find(a => a.unit === 'lovelace');
    if (lovelace && /^\d+$/.test(lovelace.quantity) && BigInt(lovelace.quantity) > 0n) transfers.push({index:`output:${integer(output.output_index)}`,units:String(lovelace.quantity)});
  }
  return {block_id:block.hash,timestamp:integer(tx.block_time),confirmations,transfers};
}
