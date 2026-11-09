# Wallet address integration

Wallet tooling is maintained in the separate `marketbot-wallet` project, normally
checked out beside `marketbot-api` in the workspace. Follow its README for the
Vault-backed deployment, recovery backups and SSH tunnel. The optional batch
mode is documented separately in that project.
No seed creation, recovery, encryption or seed-based address server remains here.

## API responsibilities

- `hdNetworks.js`: persisted network identifiers, paths and scheme.
- `addressValidation.js`: mainnet public-address encoding validation using pinned
  Trust Wallet Core. This dependency is still required; it does not derive keys.
- `walletClient.js`: bounded, timed Unix-socket requests to the private address
  inventory service. An SSH tunnel can forward the socket between servers.
- `hdAddresses.js`: immutable customer assignments and per-network counters under
  a PostgreSQL wallet lock. The API database is the authoritative allocator.

The callback request is exactly `{walletId,network,index}`. A successful response
contains `{walletId,scheme,identityAddress,network,index,path,address}`. The API
checks the registered identity, persisted derivation path and address encoding
before committing an assignment. It discloses addresses only after commit.

## Production activation

1. Run API migrations through the normal deployment process.
2. Create and recovery-verify an operational wallet on a trusted operator machine
   using `marketbot-wallet`; keep cold treasury recovery separate.
3. Provision it once into Vault KV v2 and start the private Vault-backed address
   service. Pin the KV version, wallet ID and independently verified BTC identity.
4. Forward its Unix socket to the API host, with private permissions and a numeric
   owner UID matching the API container user.
5. Register the permanent wallet ID, `trust-core-mainnet-v1` scheme and verified
   BTC identity using operator database credentials. Never reuse IDs for a seed.
6. Set `walletId` and `socketPath` in `CRYPTO_CONFIG_FILE`, configure verified node
   providers, restart the API and perform controlled tests on every enabled network.

The production Compose mount exposes `<deploy-root>/config` at `/etc/marketbot`.
The wallet runbook uses host `config/wallet-runtime/wallet.sock`, visible to the
API as `/etc/marketbot/wallet-runtime/wallet.sock`. No seed/key files belong there.

Runtime DB credentials must not own the HD tables or register/disable wallets.
Grant allocator SELECT on registrations, SELECT/INSERT on addresses, and
SELECT/INSERT/UPDATE on counters. Address rows and registered identities remain
immutable. Keep schema migrations and provisioning under operator credentials.

Back up assignments and counters. Do not share one wallet inventory across
independent allocator databases or resume from an old database snapshot without
reconciling every disclosed address. Vault-backed mode derives on demand; optional
batch mode requires refills before exhaustion. Failed lookups roll back allocation
rather than skipping indexes or recycling addresses.

Deposit verification and manual withdrawal review remain in
[customer crypto funding](customer-crypto.md). The optional API payout worker is described in [crypto payout execution](crypto-payouts.md).
It requires a separate signing service; the address inventory service cannot sign.
Sweeping and automatic deposit scanning remain outside this API.
