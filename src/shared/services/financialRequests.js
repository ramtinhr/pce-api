import { REJECTIONS } from '../infrastructure/exchange.js';
import { createHash, randomUUID } from 'node:crypto';
import { withTransaction } from '../infrastructure/db.js';
import { exchangeDbError, httpError } from '../domain/errors.js';

export function requestKey(value) {
  if (typeof value !== 'string' || !/^[\x21-\x7e]{8,128}$/.test(value)) {
    throw httpError(400,'Idempotency-Key is required (8-128 visible ASCII characters)');
  }
  return value;
}
export function canonicalAmount(value) {
  const [whole, fraction=''] = value.split('.');
  const tail=fraction.replace(/0+$/,'');
  return `${whole.replace(/^0+(?=\d)/,'')}${tail ? `.${tail}` : ''}`;
}
function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value==='object') return Object.fromEntries(Object.keys(value).sort().map(k=>[k,sorted(value[k])]));
  return value;
}
const fingerprint = payload => createHash('sha256').update(JSON.stringify(sorted(payload))).digest('hex');

export class FinancialRequests {
  constructor(pool) { this.pool=pool; }
  async #claim(c,key,operation,payload,external=false) {
    if(operation!=='wallet.move' && (await c.query('SELECT id FROM exchange.wallet_entries WHERE idempotency_key=$1',[key])).rows.length) {
      throw httpError(409,'this Idempotency-Key was already committed by another financial writer');
    }
    await c.query(`INSERT INTO public.marketbot_financial_requests
      (idempotency_key,operation,payload_hash,command_id,order_id) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(idempotency_key) DO NOTHING`,[key,operation,fingerprint(payload),external?randomUUID():null,external?randomUUID():null]);
    const row=(await c.query('SELECT * FROM public.marketbot_financial_requests WHERE idempotency_key=$1 FOR UPDATE',[key])).rows[0];
    if(row.operation!==operation || row.payload_hash!==fingerprint(payload)) throw httpError(409,'this Idempotency-Key was already used for a different request');
    return row;
  }
  async atomic(key,operation,payload,work) {
    requestKey(key);
    try {
      return await withTransaction(this.pool,async c=>{
        const row=await this.#claim(c,key,operation,payload);
        if(row.status==='completed') return { result:row.response_body,replayed:true };
        const result=await work(c,row);
        await c.query(`UPDATE public.marketbot_financial_requests SET status='completed',response_status=200,
          response_body=$2,updated_at=now() WHERE id=$1`,[row.id,JSON.stringify(result)]);
        return { result,replayed:false };
      });
    } catch(err) { throw exchangeDbError(err); }
  }
  async #save(id,response) {
    await this.pool.query(`UPDATE public.marketbot_financial_requests SET status='completed',response_status=$2,
      response_body=$3,updated_at=now() WHERE id=$1 AND status<>'completed'`,[id,response.status,JSON.stringify(response.body)]);
  }
  async reconcile(row) {
    if(row.status==='completed') return { status:row.response_status,body:row.response_body };
    const {rows}=await this.pool.query(`SELECT id,user_id,symbol,side,price,quantity,filled_quantity,filled_quote,status,created_at,updated_at
      FROM exchange.orders WHERE id=$1`,[row.order_id]);
    if(!rows.length) return null;
    const trades=(await this.pool.query('SELECT * FROM exchange.trades WHERE (buy_user_id=$2 AND buy_order_id=$1) OR (sell_user_id=$2 AND sell_order_id=$1) ORDER BY seq',[row.order_id,rows[0].user_id])).rows;
    const response={status:200,body:{order:rows[0],orders:rows,trades,request_id:row.id,reconciled:true}};
    await this.#save(row.id,response);
    return response;
  }
  async external(key,payload,send) {
    requestKey(key);
    let claimed;
    try {
      claimed=await withTransaction(this.pool,async c=>{
        const row=await this.#claim(c,key,'exchange.place',payload,true);
        if(row.status!=='prepared') return { row,dispatch:false };
        await c.query("UPDATE public.marketbot_financial_requests SET status='dispatching',updated_at=now() WHERE id=$1",[row.id]);
        return {row,dispatch:true};
      });
    } catch(err) { throw exchangeDbError(err); }
    const {row,dispatch}=claimed;
    if(!dispatch) {
      const known=await this.reconcile(row);
      if(known) return known;
      return this.pending(row);
    }
    try {
      const response=await send(row);
      await this.#save(row.id,response);
      return response;
    } catch (err) {
      // A bridge preflight failure guarantees producer.send was never invoked.
      // Retain the IDs, but allow retrying this demonstrably unsent command.
      if(err.notDispatched===true) {
        await this.pool.query("UPDATE public.marketbot_financial_requests SET status='prepared',updated_at=now() WHERE id=$1 AND status='dispatching'",[row.id]);
        return {status:503,body:{error:err.message,request_id:row.id,order_id:row.order_id,status:'prepared'}};
      }
      this.log?.warn({request_id:row.id,code:err.code,statusCode:err.statusCode},'exchange request outcome is unknown');
      // Dispatch may have reached Kafka/engine. Never automatically send again.
      await this.pool.query("UPDATE public.marketbot_financial_requests SET status='unknown',updated_at=now() WHERE id=$1 AND status='dispatching'",[row.id]);
      const current=await this.get(row.id);
      if(current.status==='completed') return {status:current.response_status,body:current.response_body};
      return this.pending(row);
    }
  }
  pending(row) {
    return {status:202,body:{request_id:row.id,order_id:row.order_id,status:'unknown',
      message:'The order outcome is not confirmed. Poll this request; do not submit a new key.'}};
  }
  async get(id) {
    const row=(await this.pool.query('SELECT * FROM public.marketbot_financial_requests WHERE id=$1',[id])).rows[0];
    if(!row) throw httpError(404,'financial request not found');
    return row;
  }
  async recordEvent(event) {
    if(!event.command_id) return;
    const row=(await this.pool.query('SELECT * FROM public.marketbot_financial_requests WHERE command_id=$1',[event.command_id])).rows[0];
    if(!row || row.status==='completed') return;
    await this.#save(row.id,eventResponse(event,201,row.id));
  }
}

export function eventResponse(event,status=201,requestId) {
  const reason=event.rejected_reason;
  return reason ? {status:reason==='internal_error'?502:409,body:{error:REJECTIONS[reason]??reason,reason,event,request_id:requestId}}
    : {status,body:{order:event.orders[0]??null,orders:event.orders,trades:event.trades,event,request_id:requestId}};
}
