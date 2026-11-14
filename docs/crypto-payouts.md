# Crypto withdrawal execution

Migration 012 adds a durable payout queue to the existing crypto withdrawal flow.
Customer creation reserves the exact principal; admin approval moves the withdrawal
into processing and inserts its signing intent in the same transaction. The API's
worker dispatches configured asset/network pairs, verifies confirmation through the
existing two independent nodes, and debits the reservation atomically with payout
proof and review history. Network fees remain an operator expense.

This is the API side of execution. The separate `marketbot-wallet` project currently
provides addresses only and rejects signing. Automatic payouts are **not operational**
until a custody service implements the protocol below. The API never receives keys,
signed transaction bytes, or seed material. No contracts have been deployed.

## Customer withdrawal limits

Each new customer withdrawal is limited to **200 USDT equivalent**. A user's
combined allowance across all crypto assets and networks is **2,000 USDT**:
pending/processing requests remain counted regardless of age, plus payments
completed during the preceding rolling 24 hours. Cancellation/rejection releases
unused allowance. Retrying an identical idempotency key does not charge it again.
The user's database row is locked through valuation, budget checking and balance
reservation to serialize simultaneous requests across assets and API instances.

USDT is the denomination itself. Other assets use the highest fresh ask from the
bot's Redis price snapshots for `ASSET_USDT`, or conservatively divide the highest
`ASSET_IRT` ask by the lowest `USDT_IRT` bid. Quotes must be at most 30 seconds old;
missing/stale prices fail closed. Decimal arithmetic rounds the USDT risk value
up. The rate, source and USDT value are stored immutably at request acceptance;
historical requests are not retroactively repriced. Relevant older withdrawals
without recorded valuations block new requests and cannot be approved; reject or
cancel pending old requests and have the customer resubmit. Do not invent prices
or bypass reservation accounting to migrate them.

Migration 013 must run before the updated API. No limit environment variables are
needed. These customer limits are separate from custody's independent per-asset
treasury budgets and fee caps, and do not enable automatic signing.

## Payout activation

Run `npm run migrate` before deploying. Existing processing requests are deliberately
not backfilled: an operator may already have sent them. They remain manually verified.
New approvals use the current configuration; the resulting intent is immutable.
Without `payouts` in `CRYPTO_CONFIG_FILE`, all networks keep their manual workflow.

Add this optional object to the existing crypto JSON configuration, alongside its
existing verification `networks` and wallet address-service settings:

```json
{
  "payouts": {
    "socketPath": "/etc/marketbot/payout-runtime/payout.sock",
    "networks": {
      "TRC20": {
        "assets": ["USDT", "TRX"],
        "maxFeeUnits": "10000000",
        "allowTrxBurn": false
      },
      "BEP20": {
        "assets": ["USDT", "BNB"],
        "maxFeeUnits": "1000000000000000"
      }
    }
  }
}
```

These numbers are illustrative operator limits, not network fee estimates. Choose
limits from simulations and treasury policy. The TRON cap is in sun; EVM caps are
in wei; BTC/DOGE in their smallest units, SOL in lamports, XRP in drops, ADA in
lovelace. The approved principal never includes a fee deduction. Every supported
network can be configured independently; this does not prove that the custody service
supports it. Deploy and test each custody adapter before enabling its asset list.
Keep the payout socket in a private directory with mode 0600 and an owner matching
the API UID; mount/forward it separately from the address-only service socket.

## Custody service contract (version 1)

Only local HTTP over a private Unix socket is supported. Requests time out after
15 seconds; JSON responses are limited to 16 KiB. HTTP 200 is required for success.
Failures are retried with bounded exponential backoff. A timeout is an unknown
outcome, never proof of failure. Custody must enforce all of the following:

1. `POST /v1/payouts/prepare` accepts the exact immutable intent below. Atomically
   bind its ID to its entire canonical payload, reject ID/payload conflicts, reserve
   nonce/UTXOs/sequence as appropriate, simulate fees and execution, enforce fee and
   resource limits, sign, and persist the exact signed transaction and its ID before
   returning. **Do not broadcast in prepare.** Retried calls return the identical
   transaction, including after service restart or backup recovery. Serialize shared
   treasury spends across API replicas and all treasury writers. Validate mainnet
   chain identity, destination, token contract, decimals, principal, tag, and that
   the transaction contains no unapproved transfers or allowances. Use bounded
   coin selection, safe change addresses, rent/reserve checks and compute/gas limits
   appropriate to the chain. Never build a replacement automatically.
2. Respond with `{ "intentId": "...", "network": "BEP20", "txId": "0x...",
   "feeUnits": "1000" }`. `feeUnits` is the maximum possible native fee of the
   signed transaction, not merely the current suggested fee. The API checks this
   cap and transaction-ID encoding before persisting the ID.
3. TRON additionally returns `resources` containing decimal strings `energyUnits`,
   `bandwidthUnits`, and `burnSun`. With `allowTrxBurn: false`, `burnSun` must be
   `"0"`. Custody must check available staked/delegated resources, account activation
   costs, transaction size, dynamic Energy and execution estimates before signing,
   and check resource availability again at broadcast. Estimates alone cannot
   guarantee a zero-burn execution if resources change. Custody must refuse sending
   when policy cannot be enforced. Any staking, resource delegation or rental
   procurement is separately authorized treasury work, not an API side effect.
4. `POST /v1/payouts/broadcast` receives `{ "version": 1, "intentId": "...",
   "network": "BEP20", "txId": "0x..." }`. Load only the already-persisted bytes,
   verify the IDs, and submit those bytes. Return `{ "txId": "0x..." }` for an
   accepted or already-known transaction. Never sign, refresh block references,
   replace inputs/nonces, or create another payment here. Repeated broadcasting
   of identical bytes must be safe. Retain signing state for reconciliation.

Example intent (USDT on TRON):

```json
{
  "version": 1,
  "id": "withdrawal-uuid",
  "network": "TRC20",
  "asset": "USDT",
  "contract": "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
  "decimals": 6,
  "amountUnits": "1000000",
  "destination": "recipient-mainnet-address",
  "destinationTag": null,
  "feeAsset": "TRX",
  "resourceModel": "tron-resources",
  "maxFeeUnits": "10000000",
  "allowTrxBurn": false
}
```

## Recovery and visibility

`GET /v1/crypto/withdrawals` and the existing admin list include a `payout` object
with state, transaction ID, attempts, last error code, and update time. It is null
for manual withdrawals. Asset metadata includes `withdrawal_execution` with
`manual` or `automatic_after_approval`.

Queue states: `queued` → `prepared` → `broadcast` → `confirmed`. Policy/evidence
failures move to `attention`. Each worker claims one due job with a two-minute
fenced lease and `SKIP LOCKED`; external I/O occurs outside database transactions.
Crashes before saving prepare are recovered by custody's immutable intent ID.
Crashes after broadcasting retry only that exact transaction. A crash between
settlement and recording `confirmed` is recovered from the paid withdrawal's proof.
While a payout exists, manual paid/reject actions cannot bypass its transaction.
Customer cancellation remains limited to pending requests.

Transient failures back off up to one hour. Attention, dropped, expired, reverted,
and indefinitely pending transactions retain their holds. An expired TRON/Solana
transaction is never automatically rebuilt: reconcile it first. Runtime socket
removal pauses dispatch but preserves the queue; removing payout configuration
stops the worker entirely. Neither action releases reservations.

There is deliberately no automated refund or replacement endpoint. For attention,
stop affected treasury dispatch, inspect the immutable intent and custody's durable
record, and establish the on-chain outcome with independent nodes. If the assigned
transaction succeeded, an operator can return its job to `broadcast` with an audit
record to run confirmation again. If it provably cannot execute, use a separately
reviewed reconciliation procedure for reversal/replacement. Do not delete jobs,
clear transaction IDs, reuse signing IDs, or release balances on a timeout. Those
operations can create double payouts. Database triggers prevent changing an intent
or its assigned transaction ID. Back up custody state together with API payout
identities and reconcile restores before resuming dispatch.

No production-chain payout, failover, key recovery, or contract execution was tested
by this API change. Run a small controlled end-to-end payout on every enabled network
with the actual custody service before activation. Monitor `attention`, expired
leases, oldest processing age, pending confirmations and treasury resources.

## TRON fees and similar networks

TRON uses delegated proof of stake. Its fee model separately meters transaction
bytes as Bandwidth and contract execution as Energy. TRX transfers ordinarily use
Bandwidth; TRC20 transfers also execute the token contract and consume Energy.
A custom payout contract adds deployment and execution costs and does not eliminate
the token's own Energy cost. Direct treasury transfers with staked or delegated
resources are the initial strategy. Only adopt batching after measuring total
Energy and Bandwidth per recipient against direct transfers, including deployment,
resource procurement, failed batches and contract custody risk.

- [TRON resource model](https://developers.tron.network/docs/resource-model)
- [TRON Bandwidth and Energy](https://developers.tron.network/docs/bandwidth-and-energy)
- [TRON resource payment and deployer sharing](https://developers.tron.network/docs/paying-for-resources)

Proof of stake alone does not imply this fee model. Ethereum and BNB Smart Chain
still charge gas; Solana uses fees and compute limits. Vaulta/EOS's Antelope model
is a closer resource analogue, with CPU, NET and RAM plus PowerUp resource rental.
VeChain separates VET staking from VTHO fee payment, which is another resource
planning concern but differs from TRON's Energy/Bandwidth accounting. These extra
networks are not added to the asset allowlist by this change.

- [Vaulta/EOS resources](https://docs.eosnetwork.com/docs/latest/core-concepts/resources/)
- [VeChain staking and VTHO](https://vechain.org/the-economics-of-staking-how-hayabusa-rewards-real-activity)
