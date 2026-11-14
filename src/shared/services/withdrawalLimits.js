import { httpError } from '../domain/errors.js';
import { SNAPSHOT_TTL_MS } from '../infrastructure/prices.js';

const SCALE=10n**18n;
export const WITHDRAWAL_LIMIT_USDT='200';
export const USER_WITHDRAWAL_24H_USDT='2000';
const ceil=(a,b)=>(a+b-1n)/b;
function decimal(value,roundUp=true) {
  if(typeof value!=='string'&&typeof value!=='number')throw new Error();
  const match=String(value).match(/^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/);
  if(!match)throw new Error();
  const exponent=Number(match[3]??0),fraction=match[2]??'';
  if(!Number.isInteger(exponent)||Math.abs(exponent)>36||match[1].length+fraction.length>60)throw new Error();
  const digits=BigInt(match[1]+fraction),power=18+exponent-fraction.length;
  return power>=0?digits*10n**BigInt(power):roundUp?ceil(digits,10n**BigInt(-power)):digits/10n**BigInt(-power);
}
function text(units){const s=units.toString().padStart(19,'0');return s.slice(0,-18)+'.'+s.slice(-18);}

/** USDT-denominated risk valuation, using the most conservative fresh venue quote.
 * No Number arithmetic is used for amounts, rates or accumulated limits. */
export class WithdrawalValuation {
  constructor(prices,{clock=()=>Date.now()}={}) {this.prices=prices;this.clock=clock;}
  async quote(asset,amountUnits) {
    let rate=SCALE,source={kind:'denomination',asset:'USDT'};
    if(asset.asset!=='USDT'){
      if(!this.prices)throw httpError(503,'fresh USDT valuation unavailable; withdrawal not accepted');
      const read=async symbol=>{
        const tickers=await this.prices.get(symbol),quotes=[];
        for(const [venue,t] of Object.entries(tickers)){
          try {
            const at=Date.parse(t.Timestamp),now=this.clock();
            if(!Number.isFinite(at)||now-at>SNAPSHOT_TTL_MS||at>now+5000)continue;
            const bid=decimal(t.BestBid,false),ask=decimal(t.BestAsk);
            if(bid<=0n||ask<bid)continue;
            quotes.push({venue,bid,ask});
          }catch{}
        }
        if(!quotes.length)throw new Error();
        return {ask:quotes.reduce((v,q)=>q.ask>v?q.ask:v,0n),bid:quotes.reduce((v,q)=>q.bid<v?q.bid:v,quotes[0].bid),venues:quotes.map(q=>q.venue)};
      };
      try {
        const direct=await read(`${asset.asset}_USDT`);
        rate=direct.ask;source={kind:'direct',symbol:`${asset.asset}_USDT`,venues:direct.venues};
      }catch{
        try{
          const [base,usdt]=await Promise.all([read(`${asset.asset}_IRT`),read('USDT_IRT')]);
          rate=ceil(base.ask*SCALE,usdt.bid);
          source={kind:'cross',symbols:[`${asset.asset}_IRT`,'USDT_IRT'],venues:[base.venues,usdt.venues]};
        }catch{throw httpError(503,'fresh USDT valuation unavailable; withdrawal not accepted');}
      }
    }
    const value=ceil(BigInt(amountUnits)*rate,10n**BigInt(asset.decimals));
    if(value>200n*SCALE)throw httpError(422,'maximum withdrawal is 200 USDT equivalent');
    return {value:text(value),rate:text(rate),source};
  }
}

export async function enforceUserWithdrawalLimit(c,userId,value) {
  // Caller holds the exchange.users row FOR UPDATE across valuation, check and insert.
  const totals=(await c.query(`SELECT
      count(*) FILTER (WHERE limit_usdt_value IS NULL)::int AS unvalued,
      COALESCE(sum(limit_usdt_value),0)::text AS used
    FROM public.marketbot_crypto_withdrawals
    WHERE user_id=$1 AND (status IN ('pending','processing') OR
      (status='paid' AND updated_at>clock_timestamp()-interval '24 hours'))`,[userId])).rows[0];
  if(Number(totals.unvalued)>0)throw httpError(503,'existing withdrawals require valuation before another withdrawal');
  const allowed=(await c.query('SELECT $1::numeric+$2::numeric<=2000 AS allowed',[totals.used,value])).rows[0].allowed;
  if(!allowed)throw httpError(422,'rolling 24-hour withdrawal limit is 2000 USDT per user');
}
