import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exchangeDb } from './pglite.js';
import { buildApp } from '../src/app.js';
import { ALLOW_ALL } from './allowAll.js';
import { BankAccounts } from '../src/shared/services/bankAccounts.js';

const user = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const account = { label: 'اصلی', holder_name: 'کاربر آزمایشی', iban: 'IR820540102680020817909002' };

test('saved bank accounts persist, are scoped by exchange user, reject duplicates and archive safely', async t => {
  // Admin bank changes now commit with a customer audit record. Use the full
  // migrated schema and transaction-capable pool, just as production does.
  const pg = await exchangeDb(); t.after(() => pg.end());
  const db = pg.db;
  for (const id of [user,other]) await pg.query('INSERT INTO exchange.users(id,username,display_name) VALUES($1,$2,$2)',[id,id]);
  const app = await buildApp({ pg, redis: {}, auth: ALLOW_ALL, logger: false });
  t.after(() => app.close());
  const create = await app.inject({ method: 'POST', headers: { 'x-marketbot-intent': 'backoffice-operation' }, url: `/backoffice/v1/users/${other}/bank-accounts`, payload: account });
  assert.equal(create.statusCode, 201, create.body);
  const coreId = create.json().account.id;
  assert.equal((await app.inject(`/backoffice/v1/users/${other}/bank-accounts`)).json().accounts[0].id, coreId);
  assert.equal((await app.inject({ method: 'DELETE', headers: { 'x-marketbot-intent': 'backoffice-operation' }, url: `/backoffice/v1/users/${other}/bank-accounts/${coreId}` })).statusCode, 204);
  const banks = new BankAccounts(pg);
  const saved = await banks.add(user, account);
  assert.deepEqual((await banks.list(user)).map(a => a.id), [saved.id]);
  assert.deepEqual(await banks.list(other), []);
  await assert.rejects(banks.get(other, saved.id), { code: 'bank_account_not_found' });
  await assert.rejects(banks.remove(other, saved.id), { code: 'bank_account_not_found' });
  await assert.rejects(banks.add(user, account), { code: 'bank_account_exists' });
  // Same IBAN on another user's address book does not imply verified ownership.
  await banks.add(other, account);
  // A new service instance sees the same account (the Mini App uses this data contract).
  assert.equal((await new BankAccounts(pg).get(user, saved.id)).iban, account.iban);
  await banks.remove(user, saved.id);
  assert.deepEqual(await banks.list(user), []);
  await assert.rejects(banks.get(user, saved.id), { code: 'bank_account_not_found' });
  const replacement = await banks.add(user, account);
  assert.notEqual(replacement.id, saved.id);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM public.marketbot_bank_accounts WHERE archived_at IS NOT NULL AND exchange_user_id = $1', [user])).rows[0].n, 1);
});
