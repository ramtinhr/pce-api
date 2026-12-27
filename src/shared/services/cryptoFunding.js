import { verifyAuthenticator } from './authenticator.js';
import { payoutIntent, validatePayoutSettings } from '../infrastructure/blockchain/payoutPolicy.js';
import { CryptoPayoutRepository } from '../repositories/cryptoPayouts.js';
import { lstat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { FinancialRequests, canonicalAmount, requestKey } from './financialRequests.js';
import { CRYPTO_ASSETS, cryptoAsset, amountToUnits, transactionId } from '../infrastructure/blockchain/assets.js';
import { BlockchainVerifier } from '../infrastructure/blockchain/verifier.js';
import { allocateHdAddress } from '../infrastructure/hd-wallet/hdAddresses.js';
import { validateHdAddress } from '../infrastructure/hd-wallet/addressValidation.js';
import { walletProcessClient, walletProcessReachable } from '../infrastructure/hd-wallet/walletClient.js';
import { httpError } from '../domain/errors.js';
import { isUUID } from '../infrastructure/exchange.js';
import { WithdrawalValuation, enforceUserWithdrawalLimit } from './withdrawalLimits.js';

const withdrawalColumns = `*, trim_scale(amount)::text AS amount, updated_at::text AS revision`;
function fields(body, allowed) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !allowed.includes(k))) throw httpError(400,'unknown or invalid request fields');
}
function reason(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 1000) throw httpError(400,'reason is required (maximum 1000 characters)');
  return value.trim();
}
function uuid(value) { if (!isUUID(value)) throw httpError(400,'invalid request ID'); }

/** Shared financial service; routes supply authenticated user/actor identities only. */
export class CryptoFunding {
  constructor(pg, settings = {}, { verifier = new BlockchainVerifier(settings), derive, validateAddress = validateHdAddress, valuation = new WithdrawalValuation() } = {}) {
    validatePayoutSettings(settings);
    Object.assign(this,{pg,settings,verifier,validateAddress,valuation});
    this.payouts = new CryptoPayoutRepository(pg);
    this.derive = derive ?? (settings.socketPath ? walletProcessClient(settings.socketPath) : null);
    this.requests = new FinancialRequests(pg);
  }
  async assets() {
    let walletReason = !this.settings.walletId ? 'wallet_not_configured' : !this.derive || !this.settings.socketPath ? 'wallet_process_not_configured' : null;
    if (!walletReason) {
      try {
        const socket = await lstat(this.settings.socketPath);
        if (!socket.isSocket() || socket.isSymbolicLink() || socket.uid !== process.getuid() || (socket.mode & 0o077) || !await walletProcessReachable(this.settings.socketPath)) walletReason = 'wallet_process_unavailable';
      } catch { walletReason = 'wallet_process_unavailable'; }
    }
    if (!walletReason) {
      try {
        const row = (await this.pg.query('SELECT enabled,scheme,identity_address FROM public.marketbot_hd_wallets WHERE id=$1',[this.settings.walletId])).rows[0];
        if (!row?.enabled || row.scheme !== 'trust-core-mainnet-v1' || !row.identity_address) walletReason = 'wallet_not_enabled';
      } catch { walletReason = 'wallet_registration_unavailable'; }
    }
    return {assets:CRYPTO_ASSETS.map(a => {
      const networkEnabled = this.verifier.enabled(a.network);
      const disabledReason = !networkEnabled ? 'network_not_configured' : walletReason;
      return {...a,deposit_enabled:!disabledReason,deposit_disabled_reason:disabledReason,withdrawal_enabled:networkEnabled,withdrawal_execution:settingsExecution(this.settings,a),withdrawal_fee:'0',fee_policy:'operator_pays_network_fee'};
    })};
  }
  async throttle(userId) {
    const row = await this.pg.query(`INSERT INTO public.marketbot_crypto_limits(user_id) VALUES($1)
      ON CONFLICT(user_id) DO UPDATE SET
        attempts=CASE WHEN marketbot_crypto_limits.window_at < now()-interval '1 minute' THEN 1 ELSE marketbot_crypto_limits.attempts+1 END,
        window_at=CASE WHEN marketbot_crypto_limits.window_at < now()-interval '1 minute' THEN now() ELSE marketbot_crypto_limits.window_at END
      WHERE marketbot_crypto_limits.attempts < 6 OR marketbot_crypto_limits.window_at < now()-interval '1 minute'
      RETURNING user_id`,[userId]);
    if (!row.rows.length) throw httpError(429,'too many funding requests; retry after one minute');
  }
  async active(c,userId,exclusive=false) {
    const user = (await c.query(`SELECT status FROM exchange.users WHERE id=$1 FOR ${exclusive?'UPDATE':'SHARE'}`,[userId])).rows[0];
    if (user?.status !== 'active') throw httpError(403,'active customer account required');
  }
  async address(userId,body) {
    fields(body,['asset','network']);
    const asset = cryptoAsset(body.asset,body.network);
    if (!this.settings.walletId || !this.derive || !this.verifier.enabled(asset.network)) throw httpError(503,'crypto deposits are not configured for this network');
    await this.throttle(userId);
    await this.active(this.pg,userId);
    const address = await allocateHdAddress(this.pg,{walletId:this.settings.walletId,network:asset.network,ownerId:userId},this.derive);
    return {asset:asset.asset,network:asset.network,address:address.address,contract:asset.contract ?? null,destination_tag:null};
  }
  async deposits(userId) {
    return {deposits:(await this.pg.query(`SELECT id,asset,network,tx_id,address,trim_scale(amount)::text AS amount,trim_scale(platform_fee)::text AS platform_fee,trim_scale(amount-platform_fee)::text AS net_amount,status,created_at
      FROM public.marketbot_crypto_deposits WHERE user_id=$1 ORDER BY created_at DESC,id LIMIT 100`,[userId])).rows};
  }
  async deposit(userId,body,key) {
    fields(body,['asset','network','tx_id']);
    const asset = cryptoAsset(body.asset,body.network), txId = transactionId(asset.network,body.tx_id);
    requestKey(key);
    await this.throttle(userId);
    const outcome = await this.requests.atomic(key,'crypto.deposit',{userId,...body,tx_id:txId},async c => {
      await c.query("SET LOCAL lock_timeout = '5s'");
      await this.active(c,userId);
      // Persisted successes are returned without depending on external nodes on retry.
      const known = (await c.query(`SELECT id,asset,network,tx_id,address,trim_scale(amount)::text AS amount,trim_scale(platform_fee)::text AS platform_fee,trim_scale(amount-platform_fee)::text AS net_amount,status,created_at
        FROM public.marketbot_crypto_deposits WHERE user_id=$1 AND network=$2 AND asset=$3 AND tx_id=$4`,[userId,asset.network,asset.asset,txId])).rows[0];
      if (known) return {deposit:known};
      // Use this transaction's connection; do not acquire a second connection under load.
      await this.serializeVerification(c,userId);
      const address = (await c.query(`SELECT a.* FROM public.marketbot_hd_addresses a JOIN public.marketbot_hd_wallets w ON w.id=a.wallet_id
        WHERE a.wallet_id=$1 AND a.network=$2 AND a.owner_id=$3 AND w.enabled=true`,[this.settings.walletId ?? '',asset.network,userId])).rows[0];
      if (!address) throw httpError(409,'allocate your deposit address before submitting a transaction');
      const evidence = await this.verifier.verify(asset,txId,address.address);
      if (evidence.timestamp < Math.floor(new Date(address.created_at).getTime()/1000)) throw httpError(422,'transaction predates your assigned deposit address');
      const id = randomUUID();
      const { rows: [credited] } = await c.query(`INSERT INTO public.marketbot_crypto_deposits(id,user_id,asset,network,tx_id,wallet_id,address,amount,evidence)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING trim_scale(amount-platform_fee)::text AS net`,[id,userId,asset.asset,asset.network,txId,address.wallet_id,address.address,evidence.amount,JSON.stringify(evidence)]);
      await this.claimTransfers(c,asset.network,txId,evidence,id,'deposit_id');
      await c.query('INSERT INTO exchange.wallets(user_id,asset) VALUES($1,$2) ON CONFLICT DO NOTHING',[userId,asset.asset]);
      await this.movement(c,{id,user_id:userId,asset:asset.asset,amount:credited.net},'credit','system:crypto-verifier','confirmed blockchain deposit');
      const deposit = (await c.query(`SELECT id,asset,network,tx_id,address,trim_scale(amount)::text AS amount,trim_scale(platform_fee)::text AS platform_fee,trim_scale(amount-platform_fee)::text AS net_amount,status,created_at
        FROM public.marketbot_crypto_deposits WHERE id=$1`,[id])).rows[0];
      return {deposit};
    });
    return outcome.result;
  }
  async serializeVerification(c,userId) {
    // Serialize each customer's checks across API replicas.
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`crypto:${userId}`]);
  }
  async claimTransfers(c,network,txId,evidence,id,column) {
    for (const transfer of evidence.transfers) {
      const inserted = await c.query(`INSERT INTO public.marketbot_crypto_transfers(network,tx_id,transfer_index,${column})
        VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING transfer_index`,[network,txId,transfer.index,id]);
      if (!inserted.rows.length) throw httpError(409,'blockchain transfer already used for a deposit or payout');
    }
  }
  async movement(c,w,kind,actor,why) {
    const freeze = kind === 'freeze', release = kind === 'unfreeze', credit = kind === 'credit';
    const row = (await c.query(`UPDATE exchange.wallets SET
      available=available+$3::numeric*${credit || release ? 1 : freeze ? -1 : 0},
      frozen=frozen+$3::numeric*${credit ? 0 : freeze ? 1 : -1},updated_at=now()
      WHERE user_id=$1 AND asset=$2 AND ${freeze ? "status='active' AND available >= $3::numeric" : credit ? "status <> 'closed'" : "status <> 'closed' AND frozen >= $3::numeric"}
      RETURNING id,available::text,frozen::text,locked::text`,[w.user_id,w.asset,w.amount])).rows[0];
    if (!row) throw httpError(409,'wallet unavailable or insufficient funds');
    await c.query(`INSERT INTO exchange.wallet_entries(wallet_id,user_id,asset,kind,amount,available_delta,frozen_delta,locked_delta,
      available_after,frozen_after,locked_after,reference_type,reference_id,reason,actor,details)
      VALUES($1,$2,$3,$4,$5,$5::numeric*$6,$5::numeric*$7,0,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [row.id,w.user_id,w.asset,kind,w.amount,credit || release ? 1 : freeze ? -1 : 0,credit ? 0 : freeze ? 1 : -1,
      row.available,row.frozen,row.locked,credit ? 'deposit' : 'crypto_withdrawal',w.id,why,actor,JSON.stringify(kind === 'debit' ? {source:'frozen'} : {})]);
  }
  async withdrawals(userId,query = {}) {
    if (query.status !== undefined && !['pending','processing','paid','rejected','cancelled'].includes(query.status)) throw httpError(400,'invalid withdrawal status');
    return {withdrawals:(await this.pg.query(`SELECT w.*, trim_scale(w.amount)::text AS amount, w.updated_at::text AS revision,
      CASE WHEN p.withdrawal_id IS NULL THEN NULL ELSE json_build_object(
        'state',p.state,'tx_id',p.tx_id,'attempts',p.attempts,'last_error',p.last_error,
        'updated_at',p.updated_at) END AS payout
      FROM public.marketbot_crypto_withdrawals w
      LEFT JOIN public.marketbot_crypto_payouts p ON p.withdrawal_id=w.id
      WHERE ($1::uuid IS NULL OR w.user_id=$1) AND ($2::text IS NULL OR w.status=$2)
      ORDER BY w.created_at DESC,w.id LIMIT 100`,[userId ?? null,query.status ?? null])).rows};
  }
  async withdraw(userId,body,key) {
    fields(body,['asset','network','amount','destination','destination_tag','authenticator_code']);
    const asset = cryptoAsset(body.asset,body.network);
    if (!this.verifier.enabled(asset.network)) throw httpError(503,'withdrawals are not enabled for this network');
    amountToUnits(body.amount,asset.decimals);
    if (!await this.validateAddress(asset.network,body.destination)) throw httpError(400,'invalid destination for this network');
    if ((['BTC'].includes(asset.network) && !/^(bc1|[13])/.test(body.destination)) ||
      (asset.network === 'DOGE' && !/^[DA9]/.test(body.destination)) ||
      (asset.network === 'ADA' && !body.destination.startsWith('addr1')) ||
      (asset.network === 'XRP' && !body.destination.startsWith('r')) ||
      (['ERC20','BEP20'].includes(asset.network) && /^0x0{40}$/i.test(body.destination)) ||
      (asset.contract && body.destination.toLowerCase() === asset.contract.toLowerCase())) throw httpError(400,'invalid mainnet withdrawal destination');
    const destination = ['ERC20','BEP20'].includes(asset.network) ? body.destination.toLowerCase() : body.destination;
    const tag = body.destination_tag;
    if (tag !== undefined && (asset.network !== 'XRP' || typeof tag !== 'string' || !/^\d{1,10}$/.test(tag) || BigInt(tag) > 4294967295n)) throw httpError(400,'destination_tag must be an XRP uint32 string');
    // A new code on retry must identify the same withdrawal.
    const payload = {userId,asset:body.asset,network:body.network,amount:canonicalAmount(body.amount),destination,destination_tag:tag === undefined ? null : BigInt(tag).toString()};
    requestKey(key);
    await this.throttle(userId);
    const outcome = await this.requests.atomic(key,'crypto.withdraw',payload,async c => {
      await c.query("SET LOCAL lock_timeout = '5s'");
      await this.active(c,userId,true);
      const factor = await verifyAuthenticator(c, 'customer', userId, body.authenticator_code, { required: true });
      if (factor) throw httpError(400, factor, { code: factor });
      const valuation=await this.valuation.quote(asset,amountToUnits(payload.amount,asset.decimals));
      await enforceUserWithdrawalLimit(c,userId,valuation.value);
      // Custody-owned destinations are not withdrawals: prevent paying ourselves
      // and then crediting the same funds to another customer's deposit balance.
      if ((await c.query(`SELECT 1 FROM public.marketbot_hd_addresses WHERE
        (network=$1 OR (network IN ('ERC20','BEP20') AND $1 IN ('ERC20','BEP20'))) AND
        CASE WHEN network IN ('ERC20','BEP20') THEN lower(address)=lower($2) ELSE address=$2 END`,[asset.network,destination])).rows.length) throw httpError(400,'destination belongs to this custody wallet');
      const w = (await c.query(`INSERT INTO public.marketbot_crypto_withdrawals(user_id,asset,network,amount,destination,destination_tag,limit_usdt_value,limit_price_usdt,limit_price_source)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${withdrawalColumns}`,[userId,asset.asset,asset.network,payload.amount,destination,payload.destination_tag,valuation.value,valuation.rate,JSON.stringify(valuation.source)])).rows[0];
      await this.movement(c,w,'freeze',`customer:${userId}`,'customer crypto withdrawal');
      return {withdrawal:w};
    });
    return outcome.result;
  }
  async cancel(userId,id,key) {
    uuid(id);
    const outcome = await this.requests.atomic(key,'crypto.withdraw.cancel',{userId,id},async c => {
      const w = (await c.query(`SELECT ${withdrawalColumns} FROM public.marketbot_crypto_withdrawals WHERE id=$1 AND user_id=$2 FOR UPDATE`,[id,userId])).rows[0];
      if (!w) throw httpError(404,'withdrawal not found');
      if (w.status !== 'pending') throw httpError(409,'only pending withdrawals can be cancelled');
      await this.movement(c,w,'unfreeze',`customer:${userId}`,'customer cancelled withdrawal');
      return {withdrawal:(await c.query(`UPDATE public.marketbot_crypto_withdrawals SET status='cancelled',updated_at=clock_timestamp() WHERE id=$1 RETURNING ${withdrawalColumns}`,[id])).rows[0]};
    });
    return outcome.result;
  }
  async review(id,action,body,actor,key,{ payoutId } = {}) {
    uuid(id);
    fields(body,['revision','reason',...(action === 'paid' ? ['tx_id'] : [])]);
    if (!['approve','reject','paid'].includes(action)) throw httpError(400,'invalid review action');
    const why = reason(body.reason);
    if (typeof body.revision !== 'string' || body.revision.length > 100) throw httpError(400,'revision is required');
    const outcome = await this.requests.atomic(key,'crypto.withdraw.review',{id,action,body,actor},async c => {
      const w = (await c.query(`SELECT ${withdrawalColumns} FROM public.marketbot_crypto_withdrawals WHERE id=$1 FOR UPDATE`,[id])).rows[0];
      if (!w) throw httpError(404,'withdrawal not found');
      const payout = (await c.query('SELECT * FROM public.marketbot_crypto_payouts WHERE withdrawal_id=$1', [id])).rows[0];
      if (payout && (action !== 'paid' || payoutId !== id || payout.tx_id !== body.tx_id || !['prepared','broadcast'].includes(payout.state))) {
        throw httpError(409,'withdrawal is managed by the payout worker; reconcile its existing transaction');
      }
      if (w.revision !== body.revision) throw httpError(409,'withdrawal changed; refresh before reviewing');
      if (w.status !== (action === 'paid' ? 'processing' : 'pending')) throw httpError(409,'withdrawal is not eligible for this action');
      if (action === 'approve') {
        if (w.limit_usdt_value == null) throw httpError(503,'withdrawal predates risk limits; cancel or reject and submit a new request');
        await this.active(c,w.user_id);
        const intent = payoutIntent(this.settings,w,cryptoAsset(w.asset,w.network));
        if (intent) await this.payouts.enqueue(c,w,intent);
      }
      let txId = null, evidence = null;
      if (action === 'paid') {
        const asset = cryptoAsset(w.asset,w.network);
        txId = transactionId(w.network,body.tx_id);
        evidence = await this.verifier.verify(asset,txId,w.destination,w.destination_tag);
        if (evidence.units !== amountToUnits(w.amount,asset.decimals)) throw httpError(422,'payout amount differs from withdrawal amount');
        if (evidence.timestamp < Math.floor(new Date(w.created_at).getTime()/1000)) throw httpError(422,'payout transaction predates withdrawal');
        await this.claimTransfers(c,w.network,txId,evidence,id,'withdrawal_id');
        await this.movement(c,w,'debit',actor,why);
      } else if (action === 'reject') await this.movement(c,w,'unfreeze',actor,why);
      const updated = (await c.query(`UPDATE public.marketbot_crypto_withdrawals SET status=$2,payout_tx_id=$3,payout_evidence=$4,updated_at=clock_timestamp()
        WHERE id=$1 RETURNING ${withdrawalColumns}`,[id,{approve:'processing',reject:'rejected',paid:'paid'}[action],txId,evidence ? JSON.stringify(evidence) : null])).rows[0];
      await c.query(`INSERT INTO public.marketbot_crypto_reviews(withdrawal_id,actor,action,reason,before_record,after_record)
        VALUES($1,$2,$3,$4,$5,$6)`,[id,actor,action,why,JSON.stringify(w),JSON.stringify(updated)]);
      return {withdrawal:updated};
    });
    return outcome.result;
  }
}

function settingsExecution(settings, asset) {
  return settings.payouts?.networks?.[asset.network]?.assets.includes(asset.asset) ? 'automatic_after_approval' : 'manual';
}
