import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { reportingDb } from '../src/shared/infrastructure/db.js';
import { amountString } from '../src/shared/infrastructure/exchange.js';
import { assessLedger } from '../src/shared/services/ledgerAudit.js';
import { WalletService } from '../src/shared/services/wallets.js';
import { buildApp } from '../src/app.js';
import { ALLOW_ALL } from './allowAll.js';
import { exchangeDb } from './pglite.js';

test('numeric database parsing is exact; only reporting explicitly approximates', async t => {
  const value = '999999999999999.123456780000000001';
  assert.equal(pg.types.getTypeParser(1700)(value), value);
  const db = await exchangeDb(); t.after(() => db.end());
  const sql = "SELECT $1::numeric AS amount, $1::text AS reference, NULL::numeric AS empty";
  assert.equal((await db.query(sql, [value])).rows[0].amount, value);
  const row = (await reportingDb(db).query(sql, [value])).rows[0];
  assert.equal(typeof row.amount, 'number');
  assert.equal(row.reference, value);
  assert.equal(row.empty, null);
});

test('financial inputs never silently round fractional JSON numbers', () => {
  for (const value of [0.123456789, 0.12345678, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, [1], {}, true, null]) {
    assert.equal(amountString(value), undefined, String(value));
  }
  assert.equal(amountString(100), '100');
  assert.equal(amountString('999999999999999.12345678'), '999999999999999.12345678');
  assert.equal(amountString('0.00000001'), '0.00000001');
  for (const value of ['0.000000001', '1e-8', '0', '-1']) assert.equal(amountString(value), undefined);
});

test('wallet movements, HTTP balances and ledger snapshots retain every decimal', async t => {
  const db = await exchangeDb(); t.after(() => db.end());
  const service = new WalletService(db);
  const id = randomUUID();
  await db.query('INSERT INTO exchange.users(id,username,display_name) VALUES($1,$2,$2)', [id,id]);
  const body = amount => ({ amount, reason: 'precision regression' });
  const first = await service.credit(id,'USDT',body('999999999999999.12345678'),'admin:test','precision-credit-1');
  assert.equal(first.wallet.available, '999999999999999.12345678');
  assert.equal(first.entry.available_after, first.wallet.available);
  const replay = await service.credit(id,'USDT',body('999999999999999.12345678'),'admin:test','precision-credit-1');
  assert.equal(replay.entry.available_after, first.wallet.available);
  let reservationId;
  for (const [kind, amount, extra] of [
    ['credit', '0.00000001'], ['freeze', '1000000000000.12345678'], ['unfreeze', '1000000000000.12345678'], ['freeze', '0.12345678'], ['debit','0.00000001', { source: 'frozen' }],
    ['unfreeze','0.12345677'], ['debit','0.00000001'],
  ]) {
    const result = await service.move(kind,id,'USDT',{ ...body(amount), ...extra, ...((kind==='unfreeze'||extra?.source==='frozen')?{reservation_id:reservationId}:{}) },'admin:test',randomUUID());
    if(kind==='freeze') reservationId=result.reservation.id;
    for (const axis of ['available','frozen','locked']) assert.equal(result.entry[`${axis}_after`],result.wallet[axis]);
  }
  const audit = await assessLedger(db);
  assert.equal(audit.has_findings,false, JSON.stringify(audit));
  // Simulate an engine lock retaining all 18 database decimal places.
  await db.query(`UPDATE exchange.wallets SET locked=0.000000000000000001 WHERE user_id=$1`,[id]);
  const locked = await service.credit(id,'USDT',body('1'),'admin:test',randomUUID());
  assert.equal(locked.entry.locked_after,'0.000000000000000001');
  const expected = (await service.get(id,'USDT')).available;
  const app = await buildApp({ pg: db, redis: {}, auth: ALLOW_ALL, logger: false });
  t.after(() => app.close());
  const response = await app.inject(`/backoffice/v1/users/${id}/wallets/USDT`);
  assert.equal(response.statusCode,200);
  assert.equal(response.json().wallet.available,expected);
  const history = (await app.inject(`/backoffice/v1/users/${id}/entries`)).json();
  assert.equal(history.entries[0].available_after,expected);
  let deliver;
  const balances = new Promise(resolve => { deliver = resolve; });
  const socket = { readyState: 1, send: raw => { const msg=JSON.parse(raw); if(msg.type==='balances') deliver(msg); }, close() {} };
  const client = { socket, userId: id, symbol: null };
  app.exchangeHub.add(client);
  app.exchangeHub.snapshot(client);
  const timer = setTimeout(() => deliver(null), 2000);
  t.after(() => clearTimeout(timer));
  const update = await balances;
  assert.ok(update, 'websocket balance update arrived');
  assert.equal(update.balances[0].available,expected);
  assert.equal(update.balances[0].locked,'0.000000000000000001');
  clearTimeout(timer);
  app.exchangeHub.remove(client);
  const bad = await app.inject({ method: 'POST', url: `/backoffice/v1/users/${id}/wallets/USDT/credit`,
    headers: { 'x-marketbot-intent': 'wallet-operation' }, payload: body(0.123456789) });
  assert.equal(bad.statusCode,400);
});

test('ledger assessment distinguishes snapshot corruption, balance drift and identity mismatches without writes', async t => {
  const db = await exchangeDb(); t.after(() => db.end());
  const id = randomUUID();
  await db.query('INSERT INTO exchange.users(id,username,display_name) VALUES($1,$2,$2)', [id,id]);
  const service = new WalletService(db);
  const result = await service.credit(id,'USDT',{amount:'1000000000000.12345678',reason:'seed'},'admin:test',randomUUID());
  await db.query("UPDATE exchange.wallet_entries SET available_after='1000000000000.1234' WHERE id=$1", [result.entry.id]);
  let audit = await assessLedger(db);
  assert.equal(audit.snapshot_mismatches,'1');
  assert.equal(audit.wallet_mismatches,'0');
  assert.equal(audit.snapshot_samples[0].expected_available,'1000000000000.123456780000000000');
  assert.equal(typeof audit.snapshot_samples[0].entry_id,'string');
  await db.query("UPDATE exchange.wallets SET available=available+0.000000000000000001 WHERE user_id=$1", [id]);
  await db.query("UPDATE exchange.wallet_entries SET asset='BTC' WHERE id=$1", [result.entry.id]);
  audit = await assessLedger(db, { sampleLimit: 0 });
  assert.equal(audit.wallet_mismatches,'1');
  assert.equal(audit.identity_mismatches,'1');
  assert.equal(audit.has_findings,true);
  assert.deepEqual(audit.snapshot_samples,[]);
  const snapshot = (await db.query('SELECT available_after::text FROM exchange.wallet_entries WHERE id=$1',[result.entry.id])).rows[0];
  assert.equal(snapshot.available_after,'1000000000000.123400000000000000','assessment must not repair records');
  assert.equal((await assessLedger(db)).wallet_samples[0].recorded_available,'1000000000000.123456780000000001');
});
