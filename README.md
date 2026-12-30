# marketbot-api

Whole-project penetration testing: [Strix setup and scope](security/strix/README.md).

CI/CD setup and runtime secret templates: [deploy/README.md](deploy/README.md).

The JSON API for [MarketBot](../marketbot), the cross-exchange arbitrage bot. It used to live inside the bot as a Gin server; it is now a separate Fastify service so the bot process does nothing but trade.

**The dashboard is its own project**, [marketbot-web](../marketbot-web) (React). This service serves only `/backoffice/v1/*`, `/health`, `/health/ready` and its API reference at `/docs`; page names below (`/market`, `/providers`, ...) refer to routes in that app.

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

The API requires its background worker. See [Jobs, retries and deployment](docs/jobs.md). Run `npm run worker` alongside the API.

```bash
cp .env.example .env     # or point it at the bot's own .env - the variable names are the same
npm install
npm run migrate          # engine schema must exist; see Financial request identities below
npm start                # http://localhost:8080/backoffice/v1 - run marketbot-web for the UI
npm run dev              # restarts on file changes
npm test
```

The bot must be running (`marketbot serve`) for live prices, balances, and the endpoints that depend on its config. Without it, database-backed pages still work and the rest answer `503` with a message saying the bot is not publishing. `GET /health/ready` reports which dependency is missing.

For local development, `docker compose up -d postgres redis` starts persistent
PostgreSQL and Redis on localhost using the credentials in `.env`. Then use
`npm run dev` and `npm run worker` in separate terminals. Alternatively run the worker with `docker compose --profile jobs up -d --build worker` after migrating.
The containerized API connects to the Compose service hostnames automatically.
Set `KAFKA_BROKERS=` in `.env` when developing authentication without Kafka.
`SMS_PROVIDER=console` logs OTP codes locally; it requires `CUSTOMER_AUTH_SECRET`
and a non-production environment (the development Compose file sets this).

Fresh development PostgreSQL volumes load the engine schema snapshot from
`test/fixtures/exchange-schema.sql`. Run `npm run migrate` (or
`docker compose run --rm api npm run migrate`) before testing customer login.
For an existing empty development volume, run `npm run db:setup:dev`: it creates
the exchange schema only when absent, then applies the API migrations. It refuses
to run with `NODE_ENV=production`. The snapshot supports customer development;
bot-owned tables and live exchange features still require their respective services.
Production must use the engine's own schema setup. Database and Redis ports bind
only to localhost.

## Deployment

See [the CI/CD guide](deploy/README.md) for source deployment (default), CI image
delivery, runtime secrets, health checks and automatic application rollback.

## Sign-in

The dashboard has its own login page; nginx adds no login of its own. Every route under `/backoffice/v1` except `POST /auth/login` and `POST /auth/logout` needs a session, and answers `401 {"error":"not signed in"}` without one — the exchange WebSocket included. `/health` stays public; `/health/ready` is only served on the host.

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

All under `/backoffice/v1`, with the same paths, parameters and response shapes the Go API had, so the pages did not change. All need a session (see Sign-in). See `/docs` for the details of each.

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
- **Only known codes can be added.** The bot registers a fixed set (`nobitex`, `wallex`, `tabdeal`, `bitpin`, `ramzinex`, `abanprime`); any other code is logged as unknown and skipped. Adding a venue is a Go package in the bot first and a row second. The catalogue in `src/backoffice/services/providers.js` and the switch in `marketbot/internal/provider/registration` are one contract.
- **Hosts are overrides, not the `base_url` column.** Each exchange package has its own host as a const; a value set here goes into `providers.config` and wins over it. The `providers.base_url` column is left alone and shown for reference only — three of the six values `marketbot seed` wrote named a host the bot has never called, so honouring it would have broken working venues. Aban Tether Prime is the exception: it publishes no fixed host, so it is required, and without one the bot skips the venue.
- **Deactivate, never delete.** `providers.id` is a foreign key from `provider_symbol_map` and `hedge_orders`, so there is no delete: a venue is taken out of trading by deactivating it.

## Users and wallets

The exchange's customers, and their money. The tables are in marketbot-engine's `exchange` schema (it migrates them), but this service is the only way a user is created or changed: nobody is seeded, and the engine only reads a user's status when an order is placed.

The code is layered: `src/backoffice/http/routes/users.js` is HTTP only, `src/shared/services/users.js` and `src/shared/services/wallets.js` hold the rules and the SQL, and errors carry their HTTP status (`src/shared/domain/errors.js`).

- **A user** has a `username` (fixed at creation), `display_name`, `first_name`, `last_name`, `email`, `phone`, `national_id`, `birth_date`, `kyc_level` (0-3), `note`, and `is_demo` (fixed at creation). Email is lowercased; a phone is stored as E.164, with Iranian mobiles (`0912...`) and Persian digits accepted; a national id must pass the national code checksum. Email, phone and national id are each unique. Unknown fields are refused, not ignored.
- **Status** is `pending`, `active`, `suspended` or `closed`, changed only through `POST /users/:id/status` with a `reason` (required to suspend or close). Only `active` users can place orders - the engine refuses others as `user_inactive`. Suspending cancels the user's open orders. Closing needs no open orders and every wallet empty, closes the wallets, and is final.
- **A wallet** is one per user and asset, opened explicitly or by its first credit. Its money is in three places: `available` (free), `frozen` (held by an admin) and `locked` (held by open orders, moved only by the engine). A wallet's own status is `active`, `frozen` or `closed`: a frozen wallet still receives credits and trade proceeds, but cannot be debited or place orders (`wallet_inactive`). Closing a wallet needs it empty; it can be reopened.
- **Movements**: `credit` adds to available; `debit` takes from available (or, with `"source": "frozen"`, from frozen - funds seized after a hold); `freeze` moves available to frozen; `unfreeze` moves it back. Each takes `amount` (at most 8 decimal places), a required `reason`, and optionally `reference_type` (`deposit`, `withdrawal`, `adjustment`, ...) and `reference_id`. Each is one conditional `UPDATE` - a balance can never go negative - and answers 409 with what the wallet has when it would.
- **The ledger** (`exchange.wallet_entries`) gets one row per movement in the same transaction: kind, amount, the delta to each of available, frozen and locked, the balances after, the reference, the reason and the actor (`admin:<username>`, or `engine` for lock, unlock and trade). A wallet always equals the sum of its entries; the tests check exactly that against real Postgres. `GET /users/:id/entries` pages it newest first (`?before=<next_before>`).
- **Idempotency.** Every movement requires an `Idempotency-Key` header of 8–128 visible ASCII characters. A queued admin credit returns HTTP 202 and its `job_id`. Reusing the key returns the original job. Other movements return their original entry on replay. A different request with the same key returns 409.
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
- **The credential envelope and the `providers.config` field names** are a contract with `marketbot/internal/provider/registration`. `src/backoffice/services/credentials.js` and that package's `credentials.go` must agree byte for byte — each pins a blob the other produced (`test/providers.test.js`, `credentials_test.go`) precisely so they cannot drift together. A change to either orphans every key already stored.
- **Fees, trade sizes and order limits are never copied here.** They come from the bot's published config. A separate fee table once drifted and the dashboard advertised profit the executor would never trade.
- **Ported calculations** — arbitrage scoring (`src/backoffice/services/arbitrage.js`), best-price projection (`src/backoffice/services/projection.js` and its SQL twin in `src/backoffice/http/routes/opportunities.js`), verified profit (`src/backoffice/services/snapshots.js`), and the reconciliation threshold (`src/backoffice/services/reconciliation.js`) — mirror Go code in the bot. If the bot's model changes, these change with it.
- **Money columns are `NUMERIC`**, which `pg` returns as strings. `src/shared/infrastructure/db.js` preserves exact strings by default. Legacy bot-report queries explicitly opt into approximate numbers; customer wallet and ledger amounts remain strings.
# parsexchangr-rezae

### Saved bank accounts

Existing authenticated admin sessions can list/create a customer's saved bank
accounts at `GET|POST /backoffice/v1/users/:id/bank-accounts`, and archive one with
`DELETE /backoffice/v1/users/:id/bank-accounts/:accountId`. Creation takes
`{label, holder_name, iban}`; Iranian IBAN checksum is checked. The table
`public.marketbot_bank_accounts` is shared with the Telegram Mini App using
the exchange user ID. Saving does not verify bank-account ownership.
`src/shared/services/bankAccounts.js` mirrors the Mini App's `server/src/bank-accounts.js`
for independent deployment; keep their schema/validation contract synchronized.
The Mini App uses its own verified sessions to access the same records, since
core API sessions currently belong to admins. No role model was introduced.

## Withdrawal review

The admin panel's `/withdrawals` page reads the Mini App's shared
`public.miniapp_withdrawals` table. Deploy the Mini App with its current schema
first (including bank destination snapshot columns); otherwise listing returns
503. Deploy this API and marketbot-web together for the review workflow.

- `GET /backoffice/v1/withdrawals`: status/search filters and pagination.
- `PATCH /backoffice/v1/withdrawals/:id`: pending requests only; edit amount,
  destination, network, beneficiary name and note. Asset and user stay fixed.
- `POST /backoffice/v1/withdrawals/:id/approve`: pending → processing; funds stay held.
- `POST /backoffice/v1/withdrawals/:id/reject`: pending/processing → rejected; release funds.
- `POST /backoffice/v1/withdrawals/:id/paid`: after the external bank transfer, queue settlement and return HTTP 202 with `withdrawal.job_id`. Funds stay reserved and rejection is blocked until the worker records the debit and marks the withdrawal paid. The worker does not initiate a bank transfer.

Writes require the admin session, `x-marketbot-intent: withdrawal-review`,
`revision` from the listed record, and a nonempty `reason` (the payout reference
for `paid`). Amounts remain decimal strings. Request row locking serializes
reviews with Mini App cancellation. Edits adjust reservations atomically; stale
reviews return 409. Each successful write stores actor, reason and before/after
snapshots in `public.marketbot_withdrawal_reviews`, created on first use, with
wallet movements recorded in `exchange.wallet_entries` in the same transaction.

## Exact customer accounting and ledger assessment

Customer wallet balances and ledger amounts/deltas/after-balances are now exact
**decimal strings** in REST and WebSocket responses. Database-backed exchange
order and trade amounts are strings too. Consumers must preserve these strings
for accounting; convert only for approximate charts or display. This changes
previous numeric response types; see `ExactDecimal` in `docs/openapi.yaml`.

Send financial wallet movements and exchange limit-order prices/quantities as
strings (for example `"0.12345678"`). Fractional JSON numbers are rejected because
they may already have lost precision during JSON parsing. Safe positive integer
numbers remain accepted within the existing 15-digit input limit. The eight
fractional-digit input limit is unchanged. Manual bot RPC requests retain their
existing bot-defined format.

Postgres NUMERIC parsing now preserves strings by default. Accounting updates
and ledger writes use SQL numeric arithmetic and exact text values throughout.
Legacy bot analytics/report routes explicitly use `reportingDb` for approximate
numeric output; their chart calculations, Redis market data and bot RPC formats
have not been converted into an exact customer-accounting contract.

Run the assessment using the intended database's `DB_*` environment variables
(or its configured `.env`):

```bash
npm run --silent audit:ledger > ledger-assessment.json
```

The command opens a **read-only, repeatable-read transaction**, with a 60-second
statement timeout, and reports:

- Recorded entry after-balances differing from cumulative exact deltas.
- Current wallet balances differing from their ledger totals.
- Ledger entries whose user/asset does not match their wallet.

Counts and decimal values are strings; samples are capped at 100 per category.
Exit codes: `0` = no discrepancies found, `2` = discrepancies found, `1` = the
assessment failed (including unreachable database or missing schema). Protect
the output as financial data. The command checks all ledger history; run it
against a suitable environment with enough resources for the scan.

Expected snapshots assume complete ledger history ordered by entry ID. Missing
opening entries, another service's writer, or retained/removed history require
investigation. A discrepancy does not authorize rewriting history. This command
never updates wallets or ledger entries. Inspect findings and preserve original
records before designing any correction. Other services writing the same tables
must also preserve exact decimals; this API change cannot fix their processes.

## Financial request identities and reservations

Deploy this API and **marketbot-web** together. Wallet movements, withdrawal
reviews, exchange order placement and the demo faucet now require
`Idempotency-Key` (8–128 visible ASCII characters). Other callers must retain one
key per instruction across retries. Do not generate another key after a timeout.
The updated dashboard retains unresolved keys in localStorage across reloads and browser restarts;
only the payload digest and key are stored there.

The request record includes the operation and a fingerprint of its normalized
financial payload, including actor, source and business references. A matching
retry returns the persisted original result. Reusing a key for another payload
returns 409. Money, ledger history and completed database-only request results
commit in one transaction. Faucet credits also commit together. Responses from
an old request are historical snapshots; reload balances to see current funds.

For exchange placement, command/order IDs are stored before dispatch. In-flight
or uncertain outcomes return **202** with `request_id`, `order_id` and
`status: unknown`. Poll `GET /backoffice/v1/exchange/order-requests/:id`, or retry the
original instruction with its original key. The server reconciles an existing
engine order and records late Kafka replies. It **never automatically redispatches**
an uncertain command. A bridge preflight that proves nothing was sent returns
503/prepared and allows retrying the same stored IDs. If the engine did not persist an order and its reply was
lost, operator reconciliation is needed; the API does not claim end-to-end
exactly-once Kafka delivery. Existing bot manual orders retain their own
`client_request_id` contract. Cancels already target a stable existing order ID.

An admin `freeze` returns a `reservation` with its ID, purpose, remaining,
released and consumed amounts. To release it:

```json
{
  "amount": "20",
  "reason": "hold cleared",
  "reservation_id": "<id returned by freeze>"
}
```

Send that body to `POST /backoffice/v1/users/:id/wallets/:asset/unfreeze`, with the wallet
intent and a new instruction key. Frozen debits likewise need `reservation_id`
and `source: frozen`. Partial releases/consumption are supported. These generic
admin operations accept only that wallet's `admin_hold`; they cannot consume
withdrawal reservations. List active and exhausted holds at
`GET /backoffice/v1/users/:id/wallets/:asset/reservations`.

Withdrawal reserves are maintained by an insert trigger on their ledger entries,
so the independently deployed Mini App's existing request/cancel protocol also
updates reservation ownership. Admin edits resize the same withdrawal hold;
approval preserves it, rejection releases it, and paid consumes it. Each review
key covers its revision and reason too, so a lost response can be replayed even
after the revision has advanced. Deferred database constraints prevent **any
writer** from reducing a wallet's frozen balance below its protected reserves.
The wallet row is locked before changing a reservation.

Existing engine `locked` funds and Mini App auction/rial holds retain their own
protocols. Protected withdrawal/admin reserves are a subset of frozen funds;
legacy/unclassified frozen funds are not silently assigned to an admin hold.
Their owners must be reviewed before an explicit data migration. They cannot be
released through the new generic admin endpoint without a named admin reservation.

Apply schema changes explicitly **before starting the new API**:

```bash
npm run migrate
```

The engine must have initialized `exchange.wallets` and `exchange.wallet_entries`.
Versioned migrations run in a transaction under an advisory lock. Migration 001
adopts pending/processing withdrawal holds only when their exact per-reference
ledger totals reconcile to their amounts and total wallet funds cover them.
Inconsistent legacy records stop and roll back the migration. Resolve those
findings from the read-only ledger assessment and business records; do not
silently rewrite financial history. The deployment workflow runs this migration
before replacing the API. No migration has been applied to production in this
workspace session.

Tests include serial PostgreSQL behavior through PGlite. A separate concurrency
test uses multiple real Postgres connections when `TEST_DATABASE_URL` points to a
**dedicated empty disposable database**; CI supplies PostgreSQL 17 for it. That
test deliberately leaves its database for inspection. Never use an application
database for this test. Without that variable it is reported as skipped.

## API boundaries (breaking route change)

- Customer application: `/v1/*`.
- Backoffice application: `/backoffice/v1/*`.
- `/api/v1/*` is retired; there is no compatibility alias that mixes identities.

Backoffice routes retain their existing functionality and use the
`mb_backoffice_session` cookie, scoped to `/backoffice/v1`. Existing backoffice
browsers must sign in again. Deploy `marketbot-web` with this API version; its
API base, WebSocket paths, development proxy, and nginx proxy now use the new
namespace. Update any explicit `VITE_API_BASE` override too.

Customer handlers live in `src/customer/`, outside `requireAdmin`. They use
independent bearer sessions stored in `marketbot_customer_sessions`, and never
accept backoffice cookies. Authenticated resources derive the exchange user ID
from the customer session, not a request parameter. Existing exchange customers
are linked by their verified phone number, preserving balances and history.

Before enabling customer login:

1. Apply `npm run migrate` to the intended database. Migration 004 adds only
   customer login challenges and sessions; no production migration was run here.
2. Set an independent `CUSTOMER_AUTH_SECRET` (32+ random characters),
   then configure one SMS provider as described below.
3. Deploy the API and backoffice app together, then configure
   `marketbot-frontend` with this core API's origin and demo mode false.

SMS delivery uses a factory (`createSms`) that selects a provider strategy with
`configured` and `sendCode(phone, code)`. Login and withdrawal OTP flows share
this interface but use separate provider instances and templates. Kavenegar remains the default; switching providers requires only
configuration and a restart of both API and worker.

- Kavenegar: set `SMS_PROVIDER=kavenegar`, `KAVENEGAR_API_KEY`, and
  `KAVENEGAR_OTP_TEMPLATE` for login and
  `KAVENEGAR_WITHDRAWAL_OTP_TEMPLATE` for withdrawals.
- sms.ir: set `SMS_PROVIDER=smsir`, `SMSIR_API_KEY`, and
  `SMSIR_OTP_TEMPLATE_ID` for login and `SMSIR_WITHDRAWAL_OTP_TEMPLATE_ID`
  for withdrawals (positive integers). Create two approved verification templates
  in the sms.ir panel, both containing `#Code#`. `SMSIR_OTP_PARAMETER` is an
  optional override if both templates use a different placeholder name, without
  `#` delimiters; it defaults to `Code`. For example, `#Code#` receives
  the six-digit OTP, including any leading zeros. No sending line is required.
- Local development: `SMS_PROVIDER=console` logs codes and is forbidden in production.

The sms.ir adapter uses `POST https://api.sms.ir/v1/send/verify` with an
`X-API-KEY` header and JSON `mobile`, `templateId`, and `parameters`, following
[the official Node SDK](https://github.com/IPeCompany/SmsPanelV2.nodejs).
Configure the same login and financial templates on each enabled provider. Optionally set `SMS_FALLBACK_PROVIDER` to the secondary provider. The worker sends codes asynchronously with bounded retries and a ten-second provider timeout. A queued response confirms acceptance. See [job operations](docs/jobs.md) for retry behavior and provider monitoring.

Implemented customer routes: SMS send/verify/logout, `/me`, wallet balances and
ledger reads, saved bank destinations, and market symbols/depth/recent trades.
The market response currently returns `summary: null`; historical/24-hour
aggregates are not inferred from a short trade sample.

Gateway deposits use queued verification and wallet credit. Crypto deposit
claims and manual withdrawal requests are implemented separately under
`/v1/crypto`; see [customer crypto funding](docs/customer-crypto.md) for supported
networks, node configuration, API examples and activation requirements. Set
`CRYPTO_CONFIG_FILE` to an operator-controlled configuration file; funding stays
disabled without it. The API verifies deposits and records manual payouts; it
does not hold keys or sweep transactions. Optional automatic dispatch through an
external custody service is described in [crypto payout execution](docs/crypto-payouts.md);
the existing address-only wallet service must be extended before enabling it.

## Source modules

The source is split into `src/backoffice/`, `src/customers/`, and `src/shared/`.
The previous mixed `src/lib/`, `src/routes/`, and singular `src/customer/`
directories have been removed. See [project structure](docs/project-structure.md)
for the module tree, dependency rules, and the patterns used at each boundary.
API paths, database tables, financial calculations, and CLI commands remain the
same as before this source reorganization.

**Customer bank deposits:** Payment Hub checkout, authenticated status/history,
verified wallet crediting, webhook handling and background recovery are described
in [Customer payments](docs/customer-payments.md). Gateway adapters are independent
of the payment use cases and wallet service; configure `PAYMENT_PROVIDER` to enable.

### Customer management in the backoffice

The dashboard's **Customers** workspace uses the existing authenticated admin
session. It provides searchable real/demo accounts, profile and status edits,
exact wallet balances and ledger adjustments, saved bank accounts, and paginated
orders, trades, payment, crypto and P2P history. `GET /backoffice/v1/users/:id/history`
accepts a documented `type`, `limit` and `offset`; all queries are customer-scoped.
It exposes operational records, not customer page views or click tracking.

Apply `npm run migrate` before deploying this version. Migration
`009_customer_audit` adds persistent before/after history for backoffice profile,
status and bank changes. Those audit records commit in the same transaction as
the change. Older changes cannot be reconstructed. Wallet changes already have
an actor, reason and exact decimal amounts in the immutable wallet ledger.
`PATCH /backoffice/v1/users/:id/bank-accounts/:accountId` validates the full bank
record and audits the edit; archived destinations remain in the audit history.
Financial history is corrected through new movements or existing review flows,
not by rewriting past transactions. No new role or permission model is introduced.

### Production crypto configuration

Production Compose mounts `./config` read-only at `/etc/marketbot`. Provision
`config/crypto.json` inside `API_DEPLOY_PATH` on the server and set
`CRYPTO_CONFIG_FILE=/etc/marketbot/crypto.json` in the GitHub `API_ENV` secret.
The deploy preserves this operator-managed directory. The file must be readable
by the container's `node` user (UID/GID 1000); for credential-bearing config use
owner root, group 1000, mode 0640 and a traversable parent directory. Do not copy
wallet seeds or private keys into this file. Wallet IDs, node credentials and
socket paths must match the production setup; a local wallet socket is not
made available by this configuration mount.

## Separate wallet project

Wallet provisioning and the private Vault-backed address service live in
`marketbot-wallet`, checked out beside this repository. This API handles customer
assignments, address validation, deposit verification and the ledger. It contains
no seed-handling CLI or wallet server. See [wallet integration](docs/hd-wallet.md)
and the wallet project's README for Vault deployment instructions.


## Customer operations frontend

The trading dashboard and customer backoffice share `/backoffice/v1`, existing
admin login and permissions. The frontend is deployed separately at
`backoffice.parscryptoexchange.com`. Global customer record lists are exposed
at `/backoffice/v1/records/{resource}` alongside the existing customer, wallet,
bank-account, withdrawal and P2P endpoints.

### KYC and automatic VIP groups

Apply migration 027 and refresh the runtime grants before deploying the API and both web clients.
Review the following editable starting values under backoffice `/account-policy` before opening access.
Existing account rules and fee group codes take priority over seeded rows.

| KYC | IRT daily deposit / withdrawal | USDT and USDC daily deposit / withdrawal, each | Trading | Secured credit |
| --- | --- | --- | --- | --- |
| 0 | Blocked | Blocked | Blocked | Blocked |
| 1 | 100M / 50M | 2,500 / 500 | Allowed | Blocked |
| 2 | 400M / 200M | 5,000 / 1,000 | Allowed | Allowed |
| 3 | 2B / 1B | 10,000 / 2,000 | Allowed | Allowed |

The 30-day caps are 30 times the rolling 24-hour caps. Other coins are blocked at level 0
and have no seeded per-coin caps at verified levels. All crypto withdrawals still share
the existing USDT-equivalent risk limits. Platform transfer fees default to zero.
Review in-flight deposits before rollout since the policy can block credit for funds
already sent to a blockchain address.

| Group | Rolling 30-day executed volume (IRT) | Fresh install maker / taker (bps) |
| --- | ---: | ---: |
| standard | 0 | 20 / 25 |
| vip1 | 100,000,000 | 15 / 20 |
| vip2 | 1,000,000,000 | 10 / 15 |
| vip3 | 10,000,000,000 | 5 / 10 |
| institutional | Manual only | 5 / 10 |

An existing Standard rate caps each newly seeded rate, including when Standard is free.
Review each group separately when enabling fees later. Updating Standard does not change
previously saved group rates. A blank threshold makes a non-standard group manual only.
Thresholds are unique and the highest one met wins, regardless of group name.

The database resolves the group on demand. Each side earns price times quantity on
IRT spot and auction fills in the last 720 hours, excluding self-trades. The deferred
fee trigger sees fills in the current transaction, including the qualifying fill.
Backoffice Customers → Wallets can pin any group, including Standard. Select automatic
assignment to clear the pin. VIP assignments cannot lift a KYC restriction.

### Google Authenticator

Run `npm run migrate` before deploying this API version. Configure
`PCE_AUTHENTICATOR_KEY` as a stable, secret, 32-byte value encoded as 64 hex
characters on every API instance. For deployment, generate it with
`openssl rand -hex 32` and store it in the API secret manager. Keep a secure
backup. Changing the key without migrating enrolled secrets prevents those
accounts from using their authenticator.

For GitHub Actions deployments, update the existing multiline `API_ENV`
Actions secret in the API repository. Preserve every existing entry and add
`PCE_AUTHENTICATOR_KEY=<your generated key>` as its own line. The deployment
workflow already reads `API_ENV` and passes it to the API service. A separate
Actions secret is unnecessary. Use the same key on subsequent deployments.


Customers enroll from Account and Security, and administrators enroll from
Account Security in the backoffice. The customer flow retains SMS verification.
The admin flow retains password verification. Both require the authenticator
before creating a new session when it is enabled. Keep the authenticator's
account backup available. This release has no self-service recovery codes.
