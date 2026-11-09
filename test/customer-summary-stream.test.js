import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { CustomerHub } from "../src/shared/infrastructure/customerHub.js";

function fixture(t, summary) {
  const hub = new CustomerHub({
    exchange: Object.assign(new EventEmitter(), { depth: () => null }),
    trading: { summary },
    pg: {},
    log: { warn() {}, debug() {} },
  });
  t.after(() => hub.close());
  const add = (symbol) => {
    const messages = [];
    const client = {
      symbol,
      socket: { readyState: 1, send: (s) => messages.push(JSON.parse(s)) },
    };
    hub.add(client);
    return { client, messages };
  };
  return { hub, add };
}

test("summary reads are shared per pair and only broadcast to current subscribers", async (t) => {
  let resolve;
  let reads = 0;
  const { hub, add } = fixture(t, () => {
    reads++;
    return new Promise((r) => {
      resolve = r;
    });
  });
  const a = add("BTC_IRT"),
    b = add("BTC_IRT"),
    other = add("ETH_IRT");
  hub.snapshot(a.client);
  hub.snapshot(b.client);
  const done = hub.refreshSummary("BTC_IRT");
  await Promise.resolve();
  assert.equal(reads, 1);
  hub.remove(b.client);
  resolve({ close: 123 });
  await done;
  assert.deepEqual(a.messages.at(-1), {
    type: "summary",
    symbol: "BTC_IRT",
    summary: { close: 123 },
  });
  assert.equal(
    b.messages.some((m) => m.type === "summary"),
    false,
  );
  assert.equal(other.messages.length, 0);
});

test("summary failures allow a later retry; closed hubs discard pending reads", async (t) => {
  let reads = 0;
  const { hub, add } = fixture(t, async () => {
    if (++reads === 1) throw new Error("offline");
    return null;
  });
  const { messages } = add("BTC_IRT");
  await hub.refreshSummary("BTC_IRT");
  assert.equal(messages.length, 0);
  await hub.refreshSummary("BTC_IRT");
  assert.deepEqual(messages, [
    { type: "summary", symbol: "BTC_IRT", summary: null },
  ]);
  const done = hub.refreshSummary("BTC_IRT");
  hub.close();
  await done;
  assert.equal(messages.length, 1);
});

test('live deltas wait while an order-book snapshot is being built', (t) => {
  const { hub, add } = fixture(t, async () => null);
  const { client, messages } = add('BTC_IRT');
  client.snapshotBuffer = [];
  const depth = { type: 'depth', depth: { symbol: 'BTC_IRT', bids: [], asks: [] } };
  const trades = { type: 'trades', symbol: 'BTC_IRT', trades: [{ id: 'fill' }] };
  hub.send(client, depth);
  hub.send(client, trades);
  assert.equal(messages.length, 0);
  const queued = client.snapshotBuffer;
  client.snapshotBuffer = null;
  hub.send(client, { type: 'snapshot', symbol: 'BTC_IRT' });
  for (const message of queued) hub.send(client, message);
  assert.deepEqual(messages.map((m) => m.type), ['snapshot', 'depth', 'trades']);
});
