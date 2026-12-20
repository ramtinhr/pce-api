# Isolated production-mode security lab

Run from the API repository:

```sh
npm run security:lab:up
npm run security:lab:status
npm run security:lab:verify
npm run security:lab:scan
```

The loopback relay is http://127.0.0.1:18080. No public port is opened. It forwards
only to the lab gateway using `docker exec` and netcat, supporting local/remote
Docker without adding a public network to the containers. The scanner uses
http://lab-api:8080 on the dedicated internal front network. Strix receives copied
API and wallet source, synthetic admin/two-customer credentials, and explicit scope.
The existing production deployment is never started or modified by these commands.

Logs:

```sh
npm run security:lab:logs
tail -f .strix/lab/assessment/scan.log
```

If the Docker sandbox pull stalls or resets, use the IPv4 chunk downloader:

```sh
python3 security/strix/lab/download-sandbox.py --scan > .strix/sandbox-download.log 2>&1
# In another terminal:
tail -f .strix/sandbox-download.log
```

It downloads only the pinned public sandbox image, resumes completed 4 MiB
chunks, verifies compressed and uncompressed SHA-256 digests, imports with
`docker load`, then starts the lab scan. Registry/CDN IPv4 overrides apply only
to its curl processes; no daemon, system DNS or TLS settings are changed. If it
fails, rerun the same command to resume. Stop any earlier waiting scan first to
avoid duplicate assessments.

The lab builds current application source in `.strix/lab/build` once, without
application env files, operator config, wallet recovery, real seeds or Vault
tokens. Generated credentials and state stay under ignored `.strix/lab` with a
private parent directory. The API image runs production mode, Node 22, the same
application entry point, all API migrations and the production runtime DB grants.
The wallet uses its actual Vault Dockerfile (Node 24), a TLS Vault, AppRole login,
a read-only policy for one pinned secret and its private Unix socket protocol.
The API sees the socket but no Vault token. All balances and transactions are
synthetic. Test addresses use the public BIP39 mnemonic: NEVER send real funds.

Three internal Docker networks separate scanner/gateway, API/database/mocks, and
wallet/Vault. Only the host relay binds port 18080 on loopback. None of the lab
services receives a Docker socket or host network, and none has a public egress
network. Image builds/downloads and the host-side Strix LLM client need Internet.
This is Docker network separation, not a VM boundary against container escape.

Normal builds use `npm ci`. If downloads are unavailable,
`STRIX_LAB_OFFLINE_DEPS=1 npm run security:lab:up` copies installed dependencies
after `npm ls --omit=dev --all` validation and prunes dev dependencies offline.
`STRIX_LAB_NODE_IMAGE` can override the API base. The initial local bring-up used
the cached Node 24 image because Node 22 downloads stalled. Actual settings are
recorded in `.strix/lab/build-settings.json` and passed to the scanner. This is a
known runtime-version difference, not an exact production-image replica.

To reproduce that fallback explicitly:

```sh
STRIX_LAB_OFFLINE_DEPS=1 \
STRIX_LAB_NODE_IMAGE=node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 \
npm run security:lab:up
```

Intentional differences from production:

- Fresh fixture exchange schema, synthetic accounts, no production database copy.
- Disposable dev Vault with real TLS/AppRole enforcement; no production Raft,
  unseal, Agent renewal or HA claim. `up` reprovisions the public test wallet if
  dev Vault is recreated. Runtime tokens expire after 24 hours; rerun `up`.
- SMS adapter is redirected to a local simulator by a test-image-only preload.
- Payment Hub is simulated and requires explicit lab settlement; no bank calls.
- BTC nodes share one controllable simulator. Other networks, real-chain finality
  and independent-node disagreement are not covered by live lab tests.
- Kafka/exchange engine, trading bot, frontends, external custody signing and
  broadcasts are not running. Wallet live derivation is covered; payout code is
  available for source review only. Do not claim full production parity.
- Lab nginx uses HTTP and a minimal proxy. Public TLS, actual production nginx
  templates, SSH tunnels, host hardening and firewall rules need separate review.

`/__lab/sms`, `/__lab/payment/<id>` and `/__lab/utxo` are intentional fixture
controls on the loopback lab gateway. They are not included in production images.
Never expose this lab port publicly or use production credentials in this stack.

`npm run security:lab:down` stops only this fixed Compose project and retains its
database/socket volumes and host state. `up` resumes it, refreshes test harness
files and rotates the temporary wallet token. Application snapshots remain fixed
for reproducible findings. To test a newer application revision, preserve reports
and create a fresh lab after explicitly removing this project's disposable volumes
and `.strix/lab`; do not remove other Docker volumes.

Scan defaults: deep/full, $10 best-effort estimate and 100 turns per agent.
`STRIX_MAX_BUDGET` and `STRIX_MAX_TURNS` override them. Subscription limits apply;
budget estimates may be unavailable and are not a hard spending limit. Inspect
completion/coverage in the report even if the process exits zero.
