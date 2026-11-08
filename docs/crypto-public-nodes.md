# Public mainnet test configuration

Checked on 2026-11-07 from this development machine. The reusable endpoint
profile is `config/crypto.public-mainnet.json`. The active private configuration
is the file selected by `CRYPTO_CONFIG_FILE`; it keeps the existing wallet ID.
No seeds, passwords or API credentials are in the public profile.

These are **mainnet** endpoints, matching the existing HD derivation scheme and
pinned token contracts. A test deposit uses real assets. This profile does not
switch the application to testnets or faucets. All validation during setup used
read-only historical public transactions; no funds were sent or customer
balances credited.

## Confirmation policy

There is no protocol-wide exact safe confirmation count for every chain. For
this beta we retain these conservative application minimums; protocols with
explicit finality must also satisfy that finality check on both providers.

| API network | Assets | Application minimum | Additional requirement |
| --- | --- | --- | --- |
| BEP20 | BNB, USDT | 30 confirmations | Receipt success, canonical block, block at/below `finalized` |
| TRC20 | TRX, USDT | 20 confirmations against the solidified tip | Solidity API confirms the transaction |
| ERC20 | ETH, USDC, SHIB | 64 confirmations | Receipt success, canonical block, block at/below `finalized` |
| BTC | BTC | 6 confirmations | Mainnet genesis, canonical block; no coinbase inputs |
| DOGE | DOGE | 60 confirmations | Mainnet genesis, canonical block; no coinbase inputs or double-spend flag |
| SOL | SOL | `minConfirmations: 1` | `finalized` commitment, successful transaction and real native transfer |
| XRP | XRP | `minConfirmations: 1` | Validated successful payment and actual `delivered_amount` |
| ADA | ADA | 2160 blocks of depth | Mainnet genesis, block membership, script validity, normal lovelace outputs only |

The SOL/XRP value 1 denotes a finalized/validated transaction, not acceptance
after one arbitrary new block. ADA 2160 is a conservative beta depth, not a
claim that it equals Cardano's full protocol stability window. That window is
specified in slots as `3k/f`; it must not be confused with a count of blocks.
DOGE 60 and BSC/ETH/Tron extra depth are our operational policies rather than
mandatory protocol constants. Confirmation counts alone are never substituted
for explicit finality or token/recipient verification.

Sources:

- [Bitcoin confirmation guidance](https://bitcoin.org/en/faq#why-do-i-have-to-wait-for-confirmation)
- [BSC finalized block APIs](https://docs.bnbchain.org/bnb-smart-chain/developers/json_rpc/bsc-api-list/)
- [Ethereum proof-of-stake finality](https://ethereum.org/developers/docs/consensus-mechanisms/pos/)
- [Tron solidification threshold](https://developers.tron.network/docs/concensus)
- [Solana transaction commitment](https://solana.com/docs/rpc/http/gettransaction)
- [XRP validated final results](https://xrpl.org/docs/concepts/transactions/finality-of-results/look-up-transaction-results)
- [Cardano stability window and settlement](https://docs.cardano.org/about-cardano/learn/chain-confirmation-versus-transaction-confirmation)
- [Dogecoin Core mainnet implementation](https://github.com/dogecoin/dogecoin/blob/master/src/chainparams.cpp)

## Provider pairs

| Network | First provider | Second provider | API notes |
| --- | --- | --- | --- |
| BEP20 | `https://bsc-rpc.publicnode.com` | `https://bsc-dataseed.bnbchain.org` | Execution JSON-RPC; both support finalized blocks |
| TRC20 | `https://api.trongrid.io` | `https://tron-rpc.publicnode.com` | Both expose FullNode genesis and Solidity read routes |
| ERC20 | `https://ethereum-rpc.publicnode.com` | `https://eth.drpc.org` | Execution JSON-RPC with finalized state |
| BTC | `https://bitcoin-rpc.publicnode.com` | `https://mempool.space/api` | Core RPC plus Esplora REST |
| DOGE | `https://dogecoin.drpc.org` | `https://api.blockcypher.com/v1/doge/main` | Core RPC plus BlockCypher REST |
| SOL | `https://api.mainnet-beta.solana.com` | `https://solana-rpc.publicnode.com` | Full mainnet genesis hash and finalized transaction lookup |
| XRP | `https://xrplcluster.com` | `https://s1.ripple.com:51234` | Mainnet `network_id: 0`, API v2 transaction lookup and validated ledger |
| ADA | `https://api.koios.rest/api/v1` | `https://graph.xray.app/output/services/koios/mainnet/api/v1` | Koios REST; script validity and actual block membership checked |

Sources: [PublicNode](https://www.publicnode.com/),
[BNB endpoints](https://docs.bnbchain.org/bnb-smart-chain/developers/json_rpc/json-rpc-endpoint/),
[TronGrid](https://developers.tron.network/docs/trongrid),
[dRPC Ethereum](https://drpc.org/chainlist/ethereum-mainnet-rpc),
[dRPC Dogecoin](https://drpc.org/chainlist/dogecoin-mainnet-rpc),
[Mempool API](https://mempool.space/docs/api/rest),
[Esplora API](https://github.com/Blockstream/esplora/blob/master/API.md),
[BlockCypher API](https://www.blockcypher.com/dev/bitcoin/),
[Solana public RPC](https://solana.com/docs/references/clusters),
[XRP public servers](https://xrpl.org/docs/tutorials/public-servers),
[Koios public tier](https://koios.rest/tiers.html),
[XRAY Graph Koios service](https://github.com/xray-network/xray-graph-services/blob/main/koios-tiny-ts-client/README.md).

Different providers/hosts improve cross-checking; they do not prove that every
underlying server, validator or upstream is independent. Both responses must
agree on the block ID, timestamp, output/event indexes and exact amounts.
Output order is normalized by transfer index before comparison. Disagreement
or a failed request produces no credit. These are trusted public services, not
a cryptographic light-client proof.

Public APIs have quotas and no availability guarantee. The test profile spaces
TronGrid requests at least 500 ms apart and BlockCypher requests at least 1200
ms apart per API process, inside the existing 25-second verification budget.
BlockCypher's documented anonymous hourly limits and all provider quotas still
apply; per-process spacing does not coordinate quotas across API replicas.
TronGrid recommends an API key for production and can throttle/reject anonymous
requests. Use operator-provisioned service plans or your own nodes for sustained
usage. Keys belong in the private configuration's `headers`, not in Git.

Candidates rejected during setup included Bitcoin dRPC (paid-plan requirement),
Trezor public DOGE APIs (403 from this machine), a Koios host with an untrusted
certificate chain, and unavailable community endpoints. TLS validation and the
two-provider requirement were kept enabled. One early Tron probe timed out;
subsequent complete transaction verification passed. Never assume a public URL
will keep working because it was listed here.

## Checks and activation

Run from `marketbot-api`:

```bash
npm run crypto:check
```

This prints only public node identities/readiness, policy depths and wallet
readiness flags. It also checks approved EVM token contracts have code and the
pinned precision. It does not print secrets, derive addresses or move funds.
It exits nonzero if a node check fails. Wallet readiness is reported separately.
A successful node preflight is supplemented by the historical transaction
verification results in `docs/crypto-public-node-checks.json`.

The setup also ran the real `BlockchainVerifier` against public confirmed
transactions across all eight networks, including native TRX and TRC20 USDT.
That exercise compares both providers using the same code used for deposits.
It never invokes a customer credit or payout endpoint.

Restart the API after changing the private configuration. Settings are loaded
at API startup. The frontend reads enabled flags from `/v1/crypto/assets` and
refreshes periodically; reload the wallet after restarting.

**Wallet readiness is a separate requirement.** At the time of setup the local
wallet existed only as `local-wallet/recovery.encrypted.json` and public address
metadata; there was no running wallet socket and no enabled registration for its
wallet ID in the connected database. The configuration deliberately has no
invented socket path. Withdrawals can be requested when the matching nodes are
configured, while deposits remain disabled until the existing wallet is
recovery-verified, registered/enabled and served by the isolated wallet process.
Its password must be entered locally, never pasted into chat or configuration.
For local testing, `npm run wallet:activate:local` now provides the interactive
startup/registration flow using the existing recovery file; restart the API
after it reports ready. Deposit readiness additionally checks the live private
socket and enabled registration.
See `hd-wallet.md` for provisioning and `customer-crypto.md` for the full flow.
