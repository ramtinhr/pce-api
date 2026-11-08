import { nodeRequest, integer, requireChain, pending } from './transport.js';
const BTC_GENESIS = '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f';
const DOGE_GENESIS = '1a91e3dace36e2be3bf030a65679fe821aa1d6ef92e7c9902eb318182c355691';

// Read-only Esplora API: output values are integer satoshis, not BTC decimals.
export async function esplora(node, asset, txId, address, minimum) {
  requireChain(asset.network === 'BTC');
  const genesis = await nodeRequest(node,`/block/${BTC_GENESIS}`);
  requireChain(genesis.id === BTC_GENESIS && integer(genesis.height) === 0);
  const tx = await nodeRequest(node,`/tx/${txId}`);
  requireChain(tx.txid === txId && Array.isArray(tx.vin) && !tx.vin.some(v => v.is_coinbase === true));
  if (tx.status?.confirmed !== true) pending();
  const block = await nodeRequest(node,`/block/${tx.status.block_hash}`);
  const status = await nodeRequest(node,`/block/${tx.status.block_hash}/status`);
  requireChain(status.in_best_chain === true && block.id === tx.status.block_hash && integer(block.height) === integer(tx.status.block_height));
  const confirmations = integer(await nodeRequest(node,'/blocks/tip/height')) - integer(block.height) + 1;
  if (confirmations < minimum) pending();
  requireChain(Array.isArray(tx.vout));
  const transfers = tx.vout.flatMap((output,index) => {
    if (output.scriptpubkey_address !== address) return [];
    requireChain(/^\d+$/.test(output.value));
    return BigInt(output.value) > 0n ? [{index:`output:${index}`,units:String(output.value)}] : [];
  });
  return {block_id:block.id,timestamp:integer(block.timestamp),confirmations,transfers};
}

// Public BlockCypher endpoint, cross-checked with an independent Dogecoin Core RPC.
export async function blockcypher(node, asset, txId, address, minimum) {
  requireChain(asset.network === 'DOGE');
  const genesis = await nodeRequest(node,'/blocks/0');
  requireChain(genesis.hash === DOGE_GENESIS && integer(genesis.height) === 0);
  const tx = await nodeRequest(node,`/txs/${txId}?limit=1000`);
  requireChain(tx.hash === txId && tx.double_spend === false);
  if (Number(tx.block_height) < 0 || !tx.block_hash) pending();
  requireChain(Array.isArray(tx.inputs) && tx.inputs.length > 0 && tx.inputs.every(input => /^[0-9a-f]{64}$/.test(input.prev_hash) && !/^0{64}$/.test(input.prev_hash)));
  const block = await nodeRequest(node,`/blocks/${integer(tx.block_height)}?limit=1`);
  const tip = await nodeRequest(node,'');
  requireChain(tip.name === 'DOGE.main' && block.hash === tx.block_hash && integer(block.height) === integer(tx.block_height));
  const confirmations = Math.min(integer(tx.confirmations),integer(tip.height)-integer(block.height)+1);
  if (confirmations < minimum) pending();
  // Refuse paginated/truncated evidence instead of crediting only part of a tx.
  requireChain(Array.isArray(tx.outputs) && integer(tx.vout_sz) === tx.outputs.length && !tx.next_outputs);
  const transfers = tx.outputs.flatMap((output,index) => {
    if (output.addresses?.length !== 1 || output.addresses[0] !== address) return [];
    requireChain(/^\d+$/.test(output.value));
    return BigInt(output.value) > 0n ? [{index:`output:${index}`,units:String(output.value)}] : [];
  });
  const timestamp = Math.floor(Date.parse(block.time)/1000);
  requireChain(Number.isSafeInteger(timestamp) && timestamp > 0);
  return {block_id:block.hash,timestamp,confirmations,transfers};
}

export async function koios(node, asset, txId, address, minimum) {
  requireChain(asset.network === 'ADA');
  const [genesis] = await nodeRequest(node,'/genesis');
  requireChain(genesis?.networkid === 'Mainnet' && integer(genesis.networkmagic) === 764824073);
  const rows = await nodeRequest(node,'/tx_info',{_tx_hashes:[txId],_scripts:true});
  if (!rows.length) pending();
  requireChain(rows.length === 1);
  const tx = rows[0];
  requireChain(tx.tx_hash === txId && Array.isArray(tx.outputs));
  // Older Koios responses expose validity on every Plutus contract rather than
  // the top-level tx. With _scripts=true an empty list is a native-only tx.
  requireChain(tx.valid_contract === true || (tx.valid_contract === undefined && Array.isArray(tx.plutus_contracts) && tx.plutus_contracts.every(script => script.valid_contract === true)));
  const blocks = await nodeRequest(node,'/block_info',{_block_hashes:[tx.block_hash]});
  requireChain(blocks.length === 1 && blocks[0].hash === tx.block_hash && integer(blocks[0].block_height) === integer(tx.block_height));
  const block = blocks[0];
  const confirmations = integer(block.num_confirmations);
  if (confirmations < minimum) pending();
  const members = await nodeRequest(node,'/block_txs',{_block_hashes:[tx.block_hash]});
  requireChain(Array.isArray(members) && members.some(member => member.tx_hash === txId && member.block_hash === block.hash));
  // Only normal outputs count. collateral_output is deliberately excluded.
  const transfers = tx.outputs.flatMap(output => {
    if (output.payment_addr?.bech32 !== address) return [];
    requireChain(output.tx_hash === txId && /^\d+$/.test(output.value));
    return BigInt(output.value) > 0n ? [{index:`output:${integer(output.tx_index)}`,units:String(output.value)}] : [];
  });
  requireChain(integer(tx.tx_timestamp) === integer(block.block_time));
  return {block_id:block.hash,timestamp:integer(block.block_time),confirmations,transfers};
}
