import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { watchAuction } from '../src/shared/infrastructure/auction-notifications.js';

test('shared database auction commits refresh both public books and session-specific orders', async () => {
  const connection = Object.assign(new EventEmitter(), {
    query: async sql => assert.equal(sql, 'LISTEN marketbot_auction_changed'),
    release() { this.released = true; },
  });
  const messages = [];
  const balances = [];
  const hub = {
    pg: { connect: async () => connection }, log: { warn(err) { throw err; } },
    clients: new Set([{ symbol: 'USDT_IRT', userId: 'a' }, { symbol: 'BTC_IRT', userId: 'b' }]),
    auction: {
      book: async symbol => ({ symbol }), offers: async () => [], trades: async () => [],
      orders: async userId => [{ id: `order-${userId}` }],
    },
    send: (client, message) => messages.push({ userId: client.userId, ...message }),
    refreshBalances: userId => balances.push(userId),
  };
  const stop = watchAuction(hub);
  await setImmediate();
  messages.length = 0; balances.length = 0;
  connection.emit('notification', { channel: 'marketbot_auction_changed', payload: 'USDT_IRT' });
  await setImmediate();
  assert.equal(messages.filter(m => m.type === 'auction_book').length, 1);
  assert.equal(messages.find(m => m.type === 'auction_book').userId, 'a');
  for (const m of messages.filter(m => m.type === 'auction_user'))
    assert.deepEqual(m.orders, [{ id: `order-${m.userId}` }]);
  assert.deepEqual(balances.sort(), ['a', 'b']);
  stop();
  assert.equal(connection.released, true);
});
