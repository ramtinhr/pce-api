# Customer crypto funding (manual beta)

Customer APIs use the existing customer Bearer session. Backoffice APIs use the
existing admin cookie. The API never accepts a customer ID, deposit amount,
receiving address, token contract or node URL from a deposit claim.

## Asset/network allowlist

| Asset | API network | Blockchain | Precision |
| --- | --- | --- | --- |
| USDT | BEP20 | BNB Smart Chain (Binance-Peg token) | 18 |
| USDT | TRC20 | Tron | 6 |
| BTC | BTC | Bitcoin | 8 |
| TRX | TRC20 | Tron | 6 |
| ETH | ERC20 | Ethereum | 18 |
| BNB | BEP20 | BNB Smart Chain | 18 |
| DOGE | DOGE | Dogecoin | 8 |
| SOL | SOL | Solana | 9 |
| XRP | XRP | XRP Ledger | 6 |
| ADA | ADA | Cardano | 6 |
| USDC | ERC20 | Ethereum | 6 |
| SHIB | ERC20 | Ethereum | 18 |

Network codes reuse the HD wallet's persisted identifiers; `ERC20` also denotes
native ETH and `TRC20` also denotes native TRX. Tokens share their underlying
network's customer address. USDT on Ethereum and USDC on BSC are not enabled.
The contract allowlist is pinned in `src/shared/infrastructure/blockchain/assets.js`.
A token with an identical name/symbol at a different address is never credited.
BSC USDT is Binance-Peg USDT, with its associated bridge/issuer exposure.

## Activation

A researched public mainnet test profile is provided in `config/crypto.public-mainnet.json`.
See [public providers and confirmation policy](crypto-public-nodes.md) and run
`npm run crypto:check` to inspect configured node and wallet readiness.
Bitcoin Esplora, Dogecoin BlockCypher and Cardano Koios provider formats are supported
using each node’s `api` field in that profile.

1. Run `npm run migrate` (migration 005 owns new customer records; it does not
   require the independently deployed Mini App's withdrawal tables).
2. Provision and independently verify the HD wallet according to `hd-wallet.md`.
   Only the isolated wallet process receives seeds. The API receives its private
   socket and allocator database grants, never seed/key mounts.
3. Copy `config/crypto.example.json` to an operator-controlled location outside
   Git. Set its wallet ID and socket path; replace placeholder nodes. Remove
   networks until their nodes and custody recovery have been verified. Set
   `CRYPTO_CONFIG_FILE` to this absolute file path and restart the API. Protect
   the file if URLs/headers contain provider credentials. Never log its contents.
4. Each enabled network requires **two different hosts operated independently**.
   Two endpoints from the same backend do not provide independent confirmation.
   Configuration cannot lower the built-in confirmation minimums. SOL/XRP use finality rather than configurable depth; their minConfirmations must be 1 if supplied. HTTPS is
   mandatory except for localhost HTTP. Redirects are refused; requests time out
   after ten seconds, each verification has a 25-second request budget, and responses are bounded. No customer-controlled URLs.
5. Validate each enabled network with controlled small transfers before funding
   beta accounts. No deployment, real wallet provisioning, or live transfers are
   performed by the implementation/tests.

Without configuration, routes exist but funding operations fail closed with 503.
`GET /v1/crypto/assets` exposes per-network enabled flags and pinned contracts.
Enabling Ethereum also enables USDC/SHIB; enabling BSC enables BNB/USDT;
enabling Tron enables TRX/USDT. There is no per-token activation override yet.

Required upstream interfaces:

- Ethereum/BSC: execution JSON-RPC, canonical receipts, block lookup and the
  `finalized` block tag. Default depths are 64 and 30 blocks respectively;
  transactions must additionally be at or below the finalized block.
- Tron: FullNode genesis lookup plus Solidity HTTP transaction, receipt, block
  and latest-block endpoints. Requires a successful solidified transaction and
  20 blocks of depth measured against the solidity tip.
- Bitcoin/Dogecoin: Core-compatible read-only JSON-RPC with historical transaction
  lookup (`txindex` or an equivalent provider), genesis and block-header lookups.
  Defaults: 6 Bitcoin / 60 Dogecoin confirmations. Coinbase/mining-reward deposits are rejected. Do not expose administrative
  node RPC methods through a public gateway.
- Solana: mainnet genesis pin and finalized `getTransaction` with `jsonParsed`
  instructions. Only successful native System Program transfers (including
  parsed inner instructions) are credited, with the recipient's net balance
  increase checked. Requires full precision JSON integer responses.
- XRP Ledger: mainnet `server_info`, API v2 `tx` and validated `ledger`. Successful
  native XRP `Payment` only; amount comes from `delivered_amount`, including
  partial payments. A supplied destination tag must match exactly.
- Cardano: two independently backed Blockfrost-compatible node/indexer APIs;
  each may need a provider `project_id` header. Genesis network magic, transaction
  validity, block confirmations and output indexes are checked. Only lovelace
  outputs count; native tokens and collateral returns do not. Default depth:
  2160 blocks. This is an indexer requirement, not a raw cardano-node RPC API.

## Deposit flow

1. `POST /v1/crypto/deposit-address` with `{"asset":"USDT","network":"BEP20"}`.
   Address derivation uses authenticated customer ownership; the same
   wallet/network/customer gets the same durable address. Never reuse a wallet ID
   for another seed. XRP gets a unique classic address, so no deposit tag is
   required (payments with unexpected tags are rejected).
2. Customer transfers to that address using the displayed network and token.
3. `POST /v1/crypto/deposits` with `{"asset":"USDT","network":"BEP20","tx_id":"0x..."}`
   and an `Idempotency-Key` (8–128 visible ASCII characters).
4. The API asks both configured nodes to verify network identity, success,
   confirmation/finality, approved token contract and receiving address. Both
   must agree on block, timestamp and individual transfer indexes/amounts. A
   transaction before address allocation cannot be claimed. Only a transfer to
   that customer's assigned address can fund their account; a sender address or
   possession of a transaction ID does not prove customer identity.
5. All matching outputs/events in that transaction are credited together. Exact
   base-unit integers become decimal strings (up to 18 decimals); floating point
   is never used for money. Credit, ledger entry and unique transfer claims
   commit in one PostgreSQL transaction. Failed verification or a database error
   leaves the wallet unchanged. Failed attempts still consume the rate limit.
6. `GET /v1/crypto/deposits` returns the latest 100 credited claims for the user.

409 means an unconfirmed/not-found transaction, conflicting claim or node
inconsistency; retry after confirmations or investigate the conflict. 422 means
invalid/nonmatching evidence, wrong contract/recipient, failed transaction or
unsupported transfer shape. 503 means an unconfigured/unavailable/busy node.
Address allocation, deposit checking and new withdrawal requests share a durable
six-attempts-per-minute limit per customer; verification is also bounded to eight
concurrent checks per API process. Successful claims can be replayed without
querying nodes (the rate limit still applies). Use the same key on retries.
There is no background deposit scanner: unconfirmed claims must be resubmitted.
Only successful claims are stored; this is not an explorer/history of failed
attempts. There is no endpoint that manually overrides verification to credit.

Native ETH/BNB currently supports direct transaction-value transfers, not internal
contract transfers. Tron supports native TransferContract and USDT Transfer logs,
not native internal transfers. Solana supports parsed native transfers rather
than arbitrary program-created balance changes. Unsupported transfers must be
investigated; never credit based on an explorer screenshot. No automatic deep
reorg clawback is implemented after the configured finality checks. Two trusted
providers are an operational trust boundary, not a cryptographic light client.

## Manual withdrawal flow

- `POST /v1/crypto/withdrawals` with `asset`, `network`, decimal-string `amount`,
  `destination` and optional XRP `destination_tag` string, plus `Idempotency-Key`.
  The account and wallet must be active. Precision and mainnet address encoding
  are validated. Destinations belonging to our HD custody are refused. The
  request, ledger freeze and identified reservation commit together. Beta fee
  policy: customer receives the requested amount; operator pays network fees.
- `GET /v1/crypto/withdrawals?status=pending` returns the user's latest 100 requests.
- `POST /v1/crypto/withdrawals/{id}/cancel` releases only that user's pending
  request. Processing/paid requests cannot be cancelled.
- Admin queue: `GET /backoffice/v1/crypto/withdrawals?status=pending`.
- Admin actions: `POST /backoffice/v1/crypto/withdrawals/{id}/approve`, `/reject`,
  `/paid`. Every action requires `Idempotency-Key`,
  `x-marketbot-intent: withdrawal-review`, `revision` from the current record,
  and a nonempty `reason`. Each action records before/after audit snapshots.
- Approve changes pending to processing, retaining the reservation. Reject is
  allowed only while pending and releases the reservation. An operator must
  approve **before** sending funds manually. The API neither signs nor broadcasts.
- `/paid` additionally requires `tx_id`. Both nodes must confirm that the payout
  delivers exactly the requested amount/asset to the destination (and tag),
  after request creation. Each output/log is globally unique across deposits
  and payouts. Only then is the frozen amount consumed and status set to paid.
  The operator is responsible for confirming the payout came from their custody
  funds; arbitrary sender addresses are not a wallet-ownership proof.
- Processing requests intentionally cannot be refunded by an ordinary API action:
  a manual broadcast may already exist. Failed/stuck payouts need operator
  investigation and a separate reconciled recovery procedure. The migration
  rejects inconsistent request/reservation changes. Never release a processing
  reservation simply because a public node timed out.

The existing `/backoffice/v1/withdrawals` endpoints continue managing Mini App
records separately. Signing, broadcasting, sweeping and automated payout recovery
remain outside this beta implementation.

## Protocol references

- [Ethereum JSON-RPC](https://ethereum.org/developers/docs/apis/json-rpc/)
- [Tron event logs](https://developers.tron.network/docs/event)
- [Tron solidified receipts](https://developers.tron.network/reference/gettransactioninfobyid-1)
- [Bitcoin Core getrawtransaction](https://bitcoincore.org/en/doc/24.0.0/rpc/rawtransactions/getrawtransaction/)
- [Dogecoin mainnet parameters](https://github.com/dogecoin/dogecoin/blob/master/src/chainparams.cpp)
- [Solana getTransaction](https://solana.com/docs/rpc/http/gettransaction)
- [Solana full mainnet genesis hash](https://solana.com/docs/payments/agentic-payments/x402)
- [XRP partial-payment handling](https://xrpl.org/docs/concepts/payment-types/partial-payments)
- [Blockfrost OpenAPI](https://github.com/blockfrost/openapi)
- [Tron USDT contract](https://tron.network/usdt?lng=en)
- [Circle Ethereum USDC](https://www.circle.com/multi-chain-usdc/ethereum)
- [SHIB issuer](https://shib.io/tokens/shib)

- [BSC USDT contract and precision registry](https://github.com/trustwallet/assets/blob/master/blockchains/smartchain/assets/0x55d398326f99059fF775485246999027B3197955/info.json)

## Starting an existing encrypted wallet for local testing

From the API repository, run this in your own interactive terminal:

```bash
npm run wallet:activate:local
```

This development-only command uses the existing `local-wallet` backup. It does
not generate a seed. It displays the BTC recovery identity, asks you to confirm
backup/recovery verification with `ENABLE`, then asks for the existing encryption
password with hidden input. Never enter that password in chat, an environment
variable, an argument or the crypto JSON file.

The command verifies authenticated recovery and the BTC identity, starts the
private address-derivation socket, enables the matching database registration
without resetting existing addresses/counters, and atomically writes the real
socket path into the existing `CRYPTO_CONFIG_FILE`. It refuses a different
registered identity, an occupied socket, unsafe file permissions or production
mode. No plaintext key or seed file is written. Keep this terminal running and
restart the API in a second terminal; then refresh the customer wallet.

Asset responses now include `deposit_disabled_reason`. Deposit readiness also
requires a reachable private socket and an enabled wallet registration. Missing
or stopped wallet processes no longer appear as a generic disabled blockchain
in the customer UI. Network enabled flags still do not continuously probe public
RPC availability. Production uses the separately isolated wallet container in
`deploy/compose.wallet.yml`, rather than this local launcher.

If the local wallet is unused and its password is lost, run
`npm run wallet:replace:local` in your own terminal. Choose a new password and
keep the new encrypted recovery backup. The command creates a new wallet ID in
a separate directory below the Git-ignored `local-wallet/` directory, retains
the old wallet files and a private configuration backup, preserves public-node
settings, and selects the new wallet for `wallet:activate:local`. It refuses
production mode, an enabled previous wallet, assigned customer addresses or
previous customer deposits. It never overwrites seed identities or resets
address counters. Then run `npm run wallet:activate:local` using the **new**
password, keep that terminal running, and restart the API in another terminal.
