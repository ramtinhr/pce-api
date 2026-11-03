# marketbot-api

The JSON API for [MarketBot](../marketbot), the cross-exchange arbitrage bot. It used to live inside the bot as a Gin server; it is now a separate Fastify service so the bot process does nothing but trade.

**The dashboard is its own project**, [marketbot-web](../marketbot-web) (React). This service serves only `/api/v1/*`, `/health`, `/health/ready` and its API reference at `/docs`; page names below (`/market`, `/providers`, ...) refer to routes in that app.

It has **no exchange credentials and never talks to an exchange**. The manual trade page asks the bot to place orders through the job queue; the bot routes, signs and books them. Everything else it serves comes from what the bot already writes:

| Source | What it holds | Written by the bot's |
|---|---|---|
| Postgres | executions, unresolved orders, ledger, balance snapshots, opportunity projections, ticker history, request logs, health events | executor, resolver, snapshotter, recorders |
| Redis `marketbot:prices:*` | current top of book per venue (30s TTL) | price updater |
| Redis `marketbot:balances:*` | cached balances per venue | balance updater |
| Redis `marketbot:bot:config` | fee table, trade-size constants, per-pair order limits, provider circuit states (60s TTL, refreshed every 15s) | `internal/botbridge` |
| Redis `marketbot:rpc:*` | job queue for the endpoints that need a live exchange call | `internal/botbridge` |
| Postgres `manual_orders`, `manual_order_legs` | operator orders and the per-venue legs placed for them | `arbitrage.ManualDesk` |
| Postgres `providers` | which venues exist, which are active, and their credentials and hosts | `marketbot seed`, and this service's providers page |
| Postgres schema `exchange` | the exchange's users, balances, orders and trades | **marketbot-engine**'s exchange module (not the bot) |
| Kafka `exchange.*` | order commands out; the exchange's events and books in | marketbot-engine, see Market below |

## Running

```bash
cp .env.example .env     # or point it at the bot's own .env - the variable names are the same
npm install
npm start                # http://localhost:8080/api/v1 - run marketbot-web for the UI
npm run dev              # restarts on file changes
npm test
```

The bot must be running (`marketbot serve`) for live prices, balances, and the endpoints that depend on its config. Without it, database-backed pages still work and the rest answer `503` with a message saying the bot is not publishing. `GET /health/ready` reports which dependency is missing.

Docker: `docker compose up -d --build` (with a `.env`) runs the image locally against the bot's Postgres and Redis on localhost — start those from the marketbot repo first.

## Deployment

This repo builds and deploys itself; the bot repo no longer knows about it.

- **CI** (`.github/workflows/ci.yml`): on push/PR to `main` — `npm ci`, parse check, tests, compose validation, then builds the image and pushes it to GHCR (`latest`, branch and sha tags) on `main`.
- **Deploy** (`.github/workflows/deploy.yml`): manual. Pulls the image on the runner, ships it plus `docker-compose.prod.yml`, `deploy/nginx/` and `.env` to the server over SSH, runs `docker compose up -d`, and waits for `/health/ready`.
- **Production stack** (`docker-compose.prod.yml`): `api`, `nginx` (TLS, `API_DOMAIN`) and `certbot`. Postgres and Redis are **not** here: they are the bot's, deployed by the marketbot repo on the same host and reached on localhost. Deploy the bot first.

Repository settings the deploy needs, in the `production` environment:

| Kind | Name | Holds |
|---|---|---|
| secret | `API_ENV` | this service's `.env` — see `.env.example` (`PORT`, `DB_*`, `REDIS_*` matching the bot, `API_DOMAIN`, `ADMIN_USERNAME`/`ADMIN_PASSWORD` for the first dashboard admin, and `CREDENTIALS_KEY` matching the bot's) |
| secret | `SSH_PRIVATE_KEY`, `SSH_KNOWN_HOSTS`, `SSH_HOST`, `SSH_USER` | same values as the bot repo |
| variable | `API_DEPLOY_PATH` | a directory on the server, **different from the bot's `DEPLOY_PATH`** |
| variable | `SSH_PORT` | optional, defaults to 22 |
| secret | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID_CICD` | optional notifications |

**Moving nginx off the bot's stack (one time).** nginx and certbot used to run in the bot's compose project. Deploy the bot first — its deploy runs `up --remove-orphans`, which stops the old nginx and frees ports 80/443 — then this project, then issue the certificate for `API_DOMAIN` once as described in `docker-compose.prod.yml`. The bot's old certificate volumes (for its former domain) are not reused and can be removed with `docker volume rm`.

**Behind Cloudflare.** Issue the first certificate with the DNS record set to DNS only (grey cloud), then turn the proxy on with SSL/TLS mode **Full (strict)**. Renewals keep working with the proxy on, since the challenge path is served on 443 too.

## Sign-in

The dashboard has its own login page; nginx adds no login of its own. Every route under `/api/v1` except `POST /auth/login` and `POST /auth/logout` needs a session, and answers `401 {"error":"not signed in"}` without one — the exchange WebSocket included. `/health` stays public; `/health/ready` is only served on the host.

- **Admins** live in `dashboard_admins`, sessions in `dashboard_sessions`. Both tables are this service's own and are created on startup (`CREATE TABLE IF NOT EXISTS`), not by `marketbot migrate`.
- **Passwords** are scrypt (N=2^15) with a per-password salt, and at least 12 characters.
- **Sessions** are a random 256-bit token in an `HttpOnly`, `SameSite=Strict` cookie (`mb_session`), `Secure` whenever the request came over HTTPS. Only the token's SHA-256 is stored. A session ends on sign-out, `SESSION_IDLE_MINUTES` (120) after its last request, `SESSION_TTL_HOURS` (12) after sign-in, and when its admin's password changes or the admin is removed.
- **Failed sign-ins** get one generic answer, take as long for an unknown username as for a wrong password, and are throttled: 5 per address and username, 30 per address, per 15 minutes (`429` with `Retry-After`).
- **The first admin** comes from `ADMIN_USERNAME`/`ADMIN_PASSWORD`, used only while there is no admin at all. After that, admins are added, reset and removed on the dashboard's Admins page. If everyone is locked out: `docker exec -it marketbot-api node src/admin.js set-password <username>` (creates the admin if missing; reads the password from the terminal).

`GET /auth/me`, `POST /auth/password` (`current_password`, `new_password`; ends your other sessions), `GET /admins`, `POST /admins` (`username`, `password`), `POST /admins/:id/password` (`password`; ends their sessions), `DELETE /admins/:id` (not yourself).

## API reference

**[`/docs`](http://localhost:8080/docs)** is the full, interactive reference: every endpoint with its parameters, request and response shapes, error cases, curl and client snippets in a dozen languages, and a *Test Request* button. It is served by this service, so requests from it run on the same origin with the same session cookie - call `POST /auth/login` from it once and every other endpoint works. The raw OpenAPI 3.1 document is at `/docs/openapi.json` and `/docs/openapi.yaml`, ready for Postman, Insomnia, Bruno or a client generator. `API_DOCS=false` stops serving it.

- **The source is [`docs/openapi.yaml`](docs/openapi.yaml)**, written by hand and rendered by [Scalar](https://scalar.com). It is not generated from route schemas on purpose: putting JSON schemas on the routes would make Fastify start coercing and stripping bodies the handlers already validate themselves.
- **It cannot drift.** `test/openapi.test.js` (also `npm run docs:check`) fails when a route is added, removed or renamed without the document, when the document is not valid OpenAPI 3.1, or when an operation lacks an id, tag, summary or its `401`. Adding a route means adding it to `docs/openapi.yaml` in the same change.

## Endpoints

All under `/api/v1`, with the same paths, parameters and response shapes the Go API had, so the pages did not change. All need a session (see Sign-in). See `/docs` for the details of each.

**Live market** (Redis): `GET /ticker/:symbol`, `/provider-quotes`, `/best-prices`, `/arbitrage`, `/balances`, `/debug/cache`

**Records** (Postgres): `GET /orders`, `/unresolved-orders`, `/providers/health-events`, `/request-logs`, `/request-logs/providers`, `/reconciliation`

**Profit** (Postgres): `GET /profit/daily`, `/profit/daily-verified`, `/balance-snapshots`, `/balance-snapshots/profit`, `/balance-snapshots/:group_id`, `/arbitrage-executions/:id/balance-impact`

**Opportunities** (Postgres): `GET /opportunity-projections`, `/opportunity-projections/export` (CSV), `/opportunity-projections/:id`, `/missed-opportunities`

**Statistics**: `GET /ticker-history` (Postgres), `/order-limits` (bot config)

**Run inside the bot** (job queue): `GET /providers`, `/order-audit`, `/arbitrage-executions/trade-report`. These need a live exchange call signed with the bot's credentials, so the bot runs them and returns the result. Signing for five exchanges is code that must exist exactly once.

**Provider settings** (`/providers`, `/provider-edit`): `GET /providers/settings`, `GET /providers/settings/:code`, `POST /providers/settings`, `PATCH /providers/settings/:code`, `POST /providers/settings/:code/{activate,deactivate}`, `PUT /providers/settings/:code/credentials`, `DELETE /providers/settings/:code/credentials/:field`, `POST /providers/settings/reload`. Every mutation needs `x-marketbot-intent: provider-settings`, for the same reason the manual trade page does. See Provider settings below.

**Manual trade** (`/manual-trade`): `GET /manual-orders/config`, `POST /manual-orders/quote`, `POST /manual-orders`, `POST /manual-orders/:id/cancel` (all run inside the bot), and `GET /manual-orders`, `/manual-orders/:id` (Postgres). Placing and cancelling require the header `x-marketbot-intent: manual-order` — a header another origin cannot send without a CORS preflight, a second guard behind the `SameSite=Strict` session cookie against a cross-site request placing an order. Placing also needs `MANUAL_ORDERS_ENABLED=true` **on the bot**, and the preview's `expected_avg_price` / `expected_quantity`; the bot re-routes against live balances and answers 409 if the books moved past the tolerance.

**Users and wallets**: `GET /users`, `POST /users`, `GET|PATCH /users/:id`, `POST /users/:id/status`, `GET|POST /users/:id/wallets`, `GET /users/:id/wallets/:asset`, `POST /users/:id/wallets/:asset/{credit,debit,freeze,unfreeze,status}`, `GET /users/:id/entries`. Every wallet change needs `x-marketbot-intent: wallet-operation`. See Users and wallets below.

**Market** (`/market`): `GET /exchange/status`, `/exchange/symbols`, `/exchange/depth/:symbol`, `/exchange/users`, `/exchange/users/:id/balances`, `/exchange/real-balances`, `/exchange/orders`, `/exchange/trades`, `/exchange/candles` (Postgres, Redis and Kafka), `POST /exchange/orders`, `POST /exchange/orders/:id/cancel`, `POST /exchange/orders/cancel-all`, `POST /exchange/users/:id/faucet`, and the WebSocket `/exchange/ws`. Every POST needs `x-marketbot-intent: market-order`. See Market below.

`POST /test-order` is kept for compatibility; like the Go original it only echoes the request.

CORS is open (`*`) but without credentials, so another origin can reach the public endpoints and nothing else: the session cookie is `SameSite=Strict` and is never sent cross-site. The dashboard therefore has to be served from the same site as the API — marketbot-web's nginx proxies `/api` for exactly that.

## Provider settings

The `/providers` page is the one place in this dashboard that **writes** rather than reads. It edits the `providers` table the bot builds its registry from: which venues exist, which are active, and — this is the part that is new to this service — each venue's API key, secret and host.

It still holds no exchange credentials in the sense that matters: it encrypts a key on the way in, serves only a mask (`••••••••abcd`) on the way out, and never calls an exchange. The bot is the only process that decrypts one.

- **Encryption.** AES-256-GCM under `CREDENTIALS_KEY`, stored in `providers.config` as `enc:v1:<base64(iv|tag|ciphertext)>`. **The bot needs the same key**, or it cannot read what this page writes. GCM rather than a plain cipher because the authentication tag is the point: a host or a key rewritten by someone with only database access would otherwise redirect signed orders, and instead fails to decrypt. Without `CREDENTIALS_KEY` the page still lists, adds and activates — only the credential form is disabled.
- **Nothing takes effect until the bot reloads.** `RegisterAllFromDB` reads this table once, when the registry is built. Every mutation here therefore asks the bot to rebuild it over the job queue (`providers.reload`), and the page reports whether that landed — a change saved but not delivered is shown as such rather than as a success. The rebuild is staged and swapped only on success, so a failed reload leaves the bot on the set it already had. It also resets every circuit breaker and rate limiter, which is why it is operator-initiated and not on a timer.
- **The bot falls back to its environment.** A venue with no key in the row still registers with `WALLEX_API_KEY` and friends, exactly as before this page existed. Nothing changes for a deployment that never opens it. The per-field "where is this coming from" the page shows is reported *by the bot*, because this service runs in a different container and cannot see that environment.
- **Only known codes can be added.** The bot registers a fixed set (`nobitex`, `wallex`, `tabdeal`, `bitpin`, `ramzinex`, `abanprime`); any other code is logged as unknown and skipped. Adding a venue is a Go package in the bot first and a row second. The catalogue in `src/lib/providers.js` and the switch in `marketbot/internal/provider/registration` are one contract.
- **Hosts are overrides, not the `base_url` column.** Each exchange package has its own host as a const; a value set here goes into `providers.config` and wins over it. The `providers.base_url` column is left alone and shown for reference only — three of the six values `marketbot seed` wrote named a host the bot has never called, so honouring it would have broken working venues. Aban Tether Prime is the exception: it publishes no fixed host, so it is required, and without one the bot skips the venue.
- **Deactivate, never delete.** `providers.id` is a foreign key from `provider_symbol_map` and `hedge_orders`, so there is no delete: a venue is taken out of trading by deactivating it.

## Users and wallets

The exchange's customers, and their money. The tables are in marketbot-engine's `exchange` schema (it migrates them), but this service is the only way a user is created or changed: nobody is seeded, and the engine only reads a user's status when an order is placed.

The code is layered: `src/routes/users.js` is HTTP only, `src/lib/users.js` and `src/lib/wallets.js` hold the rules and the SQL, and errors carry their HTTP status (`src/lib/errors.js`).

- **A user** has a `username` (fixed at creation), `display_name`, `first_name`, `last_name`, `email`, `phone`, `national_id`, `birth_date`, `kyc_level` (0-3), `note`, and `is_demo` (fixed at creation). Email is lowercased; a phone is stored as E.164, with Iranian mobiles (`0912...`) and Persian digits accepted; a national id must pass the national code checksum. Email, phone and national id are each unique. Unknown fields are refused, not ignored.
- **Status** is `pending`, `active`, `suspended` or `closed`, changed only through `POST /users/:id/status` with a `reason` (required to suspend or close). Only `active` users can place orders - the engine refuses others as `user_inactive`. Suspending cancels the user's open orders. Closing needs no open orders and every wallet empty, closes the wallets, and is final.
- **A wallet** is one per user and asset, opened explicitly or by its first credit. Its money is in three places: `available` (free), `frozen` (held by an admin) and `locked` (held by open orders, moved only by the engine). A wallet's own status is `active`, `frozen` or `closed`: a frozen wallet still receives credits and trade proceeds, but cannot be debited or place orders (`wallet_inactive`). Closing a wallet needs it empty; it can be reopened.
- **Movements**: `credit` adds to available; `debit` takes from available (or, with `"source": "frozen"`, from frozen - funds seized after a hold); `freeze` moves available to frozen; `unfreeze` moves it back. Each takes `amount` (at most 8 decimal places), a required `reason`, and optionally `reference_type` (`deposit`, `withdrawal`, `adjustment`, ...) and `reference_id`. Each is one conditional `UPDATE` - a balance can never go negative - and answers 409 with what the wallet has when it would.
- **The ledger** (`exchange.wallet_entries`) gets one row per movement in the same transaction: kind, amount, the delta to each of available, frozen and locked, the balances after, the reference, the reason and the actor (`admin:<username>`, or `engine` for lock, unlock and trade). A wallet always equals the sum of its entries; the tests check exactly that against real Postgres. `GET /users/:id/entries` pages it newest first (`?before=<next_before>`).
- **Idempotency.** Send an `Idempotency-Key` header (8-128 characters) with a movement, and a retry with the same key answers with the first entry (200, `"replayed": true`) instead of moving money again; the same key on a different request is a 409.
- **Test funds** on the market page are two credits with `reference_type: faucet`, so they are in the ledger too.

## Market

`/market` is a trading screen for the exchange's own order book, the way Nobitex, Wallex or Binance show theirs: the book with depth bars, buy and sell limit-order forms, balances, market trades, and the user's open orders, history and trades, updated live over a WebSocket, with a notification for every fill. It exists to test the matching engine with real books before real users do.

- **The matching is not here.** It runs in marketbot-engine (`src/exchange`), which writes orders, trades and the locked side of wallets. This service validates an order, sends it on `exchange.commands.v1`, and waits (10s) for the engine's one answer on `exchange.events.v1`; the reply is whatever the engine did - resting, filled, partly filled, or refused with a reason (`insufficient_balance` and so on).
- **What an order matches against.** Other users' resting orders, and every venue's liquidity from the consolidated book, fee-inclusive - price first, users first at an equal price. A resting order fills when the consolidated book later moves across it. No fee is charged to users yet.
- **Demo or live.** In the engine's demo mode (the default) a fill against a venue's liquidity is recorded on the exchange only. In live mode (`EXCHANGE_TRADING_MODE=live` on the engine **and** `EXCHANGE_HEDGING_ENABLED=true` on the bot) the bot places it on the venue first and the user gets only what executed; with the bot's `SIMULATE_ORDERS` on, that whole path runs and nothing reaches a venue. The page shows which of these it is in (the **Mode** badge, with the reason in its tooltip), asks for confirmation before an order that would spend real money, and says in a notification whenever a venue filled less than it was asked for, and why. In live mode the dashboard waits up to 70s for the engine's answer, since it comes after real venue orders.
- **Demo users only.** The page trades as any user created with `"is_demo": true` (create two, so orders can meet user against user), and **+ Test funds** credits the selected one 1,000,000,000 Toman plus that much of the pair's coin. The API refuses to trade for, or credit, a user that is not a demo user. Databases from before users were managed here keep the `demo` and `demo2` the engine used to seed.
- **The fill preview is an estimate** made from the book on screen, walking it the way the engine does. The engine's answer is what counts; comparing the two is half the point of the page.
- **Without Kafka** (`KAFKA_BROKERS` empty or unreachable) every other page works and the market page says why it cannot trade. Without the engine, orders answer 504 after 10s, and the page says no book has arrived.
- **Behind nginx** the WebSocket has its own `location` block, because the shared proxy snippet clears the `Connection` header an upgrade needs. The server pings every 30s so an idle socket survives Cloudflare.

To try it locally: start Postgres, Redis and Kafka from the marketbot repo (`docker compose up -d`, which also creates the topics), publish real books with `KAFKA_BROKERS=localhost:9092 go run ./cmd/test-marketstream` there, run marketbot-engine with `EXCHANGE_ENABLED=true`, then `npm start` here, `npm run dev` in marketbot-web, and open `/market` there.

`src/gen` is generated from `../marketbot-contracts` by `npm run proto` and committed; never edit it by hand.

## Languages

The dashboard's English/Persian translations, RTL layout and their tests moved with it to marketbot-web. The API itself returns no user-facing text beyond `{"error": "..."}` messages, which stay in English.

## Things that must stay in step with the bot

- **The `exchange.*` Kafka messages** are a contract with marketbot-engine, defined in `marketbot-contracts`. Change the `.proto`, then run `npm run proto` here and in the engine.
- **The `exchange` schema** is marketbot-engine's (`src/exchange/schema.ts`). `test/fixtures/exchange-schema.sql` is a copy of it that the tests run against; regenerate it when the engine's changes.
- **Redis keys and the bot-config shape** are a contract with `marketbot/internal/botbridge`. Change both together.
- **The credential envelope and the `providers.config` field names** are a contract with `marketbot/internal/provider/registration`. `src/lib/credentials.js` and that package's `credentials.go` must agree byte for byte — each pins a blob the other produced (`test/providers.test.js`, `credentials_test.go`) precisely so they cannot drift together. A change to either orphans every key already stored.
- **Fees, trade sizes and order limits are never copied here.** They come from the bot's published config. A separate fee table once drifted and the dashboard advertised profit the executor would never trade.
- **Ported calculations** — arbitrage scoring (`src/lib/arbitrage.js`), best-price projection (`src/lib/projection.js` and its SQL twin in `src/routes/opportunities.js`), verified profit (`src/lib/snapshots.js`), and the reconciliation threshold (`src/lib/reconciliation.js`) — mirror Go code in the bot. If the bot's model changes, these change with it.
- **Money columns are `NUMERIC`**, which `pg` returns as strings. `src/lib/db.js` parses them to numbers once, because the pages do arithmetic on them.
# parsexchangr-rezae

### Saved bank accounts

Existing authenticated admin sessions can list/create a customer's saved bank
accounts at `GET|POST /api/v1/users/:id/bank-accounts`, and archive one with
`DELETE /api/v1/users/:id/bank-accounts/:accountId`. Creation takes
`{label, holder_name, iban}`; Iranian IBAN checksum is checked. The table
`public.marketbot_bank_accounts` is shared with the Telegram Mini App using
the exchange user ID. Saving does not verify bank-account ownership.
`src/lib/bankAccounts.js` mirrors the Mini App's `server/src/bank-accounts.js`
for independent deployment; keep their schema/validation contract synchronized.
The Mini App uses its own verified sessions to access the same records, since
core API sessions currently belong to admins. No role model was introduced.

## Withdrawal review

The admin panel's `/withdrawals` page reads the Mini App's shared
`public.miniapp_withdrawals` table. Deploy the Mini App with its current schema
first (including bank destination snapshot columns); otherwise listing returns
503. Deploy this API and marketbot-web together for the review workflow.

- `GET /api/v1/withdrawals`: status/search filters and pagination.
- `PATCH /api/v1/withdrawals/:id`: pending requests only; edit amount,
  destination, network, beneficiary name and note. Asset and user stay fixed.
- `POST /api/v1/withdrawals/:id/approve`: pending → processing; funds stay held.
- `POST /api/v1/withdrawals/:id/reject`: pending/processing → rejected; release funds.
- `POST /api/v1/withdrawals/:id/paid`: processing → paid; debit held funds after
  an operator completes the external payout. This API does not send payouts.

Writes require the admin session, `x-marketbot-intent: withdrawal-review`,
`revision` from the listed record, and a nonempty `reason` (the payout reference
for `paid`). Amounts remain decimal strings. Request row locking serializes
reviews with Mini App cancellation. Edits adjust reservations atomically; stale
reviews return 409. Each successful write stores actor, reason and before/after
snapshots in `public.marketbot_withdrawal_reviews`, created on first use, with
wallet movements recorded in `exchange.wallet_entries` in the same transaction.
