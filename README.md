# marketbot-api

The JSON API and web dashboard for [MarketBot](../marketbot), the cross-exchange arbitrage bot. It used to live inside the bot as a Gin server; it is now a separate Fastify service so the bot process does nothing but trade.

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
npm start                # http://localhost:8080/dashboard
npm run dev              # restarts on file changes
npm test
```

The bot must be running (`marketbot serve`) for live prices, balances, and the endpoints that depend on its config. Without it, database-backed pages still work and the rest answer `503` with a message saying the bot is not publishing. `GET /health/ready` reports which dependency is missing.

Docker: `docker compose up -d --build` (with a `.env`) runs the image locally against the bot's Postgres and Redis on localhost — start those from the marketbot repo first.

## Deployment

This repo builds and deploys itself; the bot repo no longer knows about it.

- **CI** (`.github/workflows/ci.yml`): on push/PR to `main` — `npm ci`, parse check, tests, compose validation, then builds the image and pushes it to GHCR (`latest`, branch and sha tags) on `main`.
- **Deploy** (`.github/workflows/deploy.yml`): manual. Pulls the image on the runner, ships it plus `docker-compose.prod.yml`, `deploy/nginx/` and `.env` to the server over SSH, runs `docker compose up -d`, and waits for `/health/ready`.
- **Production stack** (`docker-compose.prod.yml`): `api`, `nginx` (TLS, basic auth, `API_DOMAIN`) and `certbot`. Postgres and Redis are **not** here: they are the bot's, deployed by the marketbot repo on the same host and reached on localhost. Deploy the bot first.

Repository settings the deploy needs, in the `production` environment:

| Kind | Name | Holds |
|---|---|---|
| secret | `API_ENV` | this service's `.env` — see `.env.example` (`PORT`, `DB_*`, `REDIS_*` matching the bot, `API_DOMAIN`, `BASIC_AUTH_*`, and `CREDENTIALS_KEY` matching the bot's) |
| secret | `SSH_PRIVATE_KEY`, `SSH_KNOWN_HOSTS`, `SSH_HOST`, `SSH_USER` | same values as the bot repo |
| variable | `API_DEPLOY_PATH` | a directory on the server, **different from the bot's `DEPLOY_PATH`** |
| variable | `SSH_PORT` | optional, defaults to 22 |
| secret | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID_CICD` | optional notifications |

**Moving nginx off the bot's stack (one time).** nginx and certbot used to run in the bot's compose project. Deploy the bot first — its deploy runs `up --remove-orphans`, which stops the old nginx and frees ports 80/443 — then this project, then issue the certificate for `API_DOMAIN` once as described in `docker-compose.prod.yml`. The bot's old certificate volumes (for its former domain) are not reused and can be removed with `docker volume rm`.

**Behind Cloudflare.** Issue the first certificate with the DNS record set to DNS only (grey cloud), then turn the proxy on with SSL/TLS mode **Full (strict)**. Renewals keep working with the proxy on, since the challenge path is served on 443 without basic auth.

## Endpoints

All under `/api/v1`, with the same paths, parameters and response shapes the Go API had, so the pages did not change.

**Live market** (Redis): `GET /ticker/:symbol`, `/best-prices`, `/arbitrage`, `/balances`, `/debug/cache`

**Records** (Postgres): `GET /orders`, `/unresolved-orders`, `/providers/health-events`, `/request-logs`, `/reconciliation`

**Profit** (Postgres): `GET /profit/daily`, `/profit/daily-verified`, `/balance-snapshots`, `/balance-snapshots/profit`, `/balance-snapshots/:group_id`, `/arbitrage-executions/:id/balance-impact`

**Opportunities** (Postgres): `GET /opportunity-projections`, `/opportunity-projections/export` (CSV), `/opportunity-projections/:id`

**Statistics**: `GET /ticker-history` (Postgres), `/order-limits` (bot config)

**Run inside the bot** (job queue): `GET /providers`, `/order-audit`, `/arbitrage-executions/trade-report`. These need a live exchange call signed with the bot's credentials, so the bot runs them and returns the result. Signing for five exchanges is code that must exist exactly once.

**Provider settings** (`/providers`, `/provider-edit`): `GET /providers/settings`, `GET /providers/settings/:code`, `POST /providers/settings`, `PATCH /providers/settings/:code`, `POST /providers/settings/:code/{activate,deactivate}`, `PUT /providers/settings/:code/credentials`, `DELETE /providers/settings/:code/credentials/:field`, `POST /providers/settings/reload`. Every mutation needs `x-marketbot-intent: provider-settings`, for the same reason the manual trade page does. See Provider settings below.

**Manual trade** (`/manual-trade`): `GET /manual-orders/config`, `POST /manual-orders/quote`, `POST /manual-orders`, `POST /manual-orders/:id/cancel` (all run inside the bot), and `GET /manual-orders`, `/manual-orders/:id` (Postgres). Placing and cancelling require the header `x-marketbot-intent: manual-order` — a header another origin cannot send without a CORS preflight, which is what stops a cross-site form riding the browser's cached basic-auth credentials. Placing also needs `MANUAL_ORDERS_ENABLED=true` **on the bot**, and the preview's `expected_avg_price` / `expected_quantity`; the bot re-routes against live balances and answers 409 if the books moved past the tolerance.

**Market** (`/market`): `GET /exchange/status`, `/exchange/symbols`, `/exchange/depth/:symbol`, `/exchange/users`, `/exchange/users/:id/balances`, `/exchange/orders`, `/exchange/trades` (Postgres and Kafka), `POST /exchange/orders`, `POST /exchange/orders/:id/cancel`, `POST /exchange/orders/cancel-all`, `POST /exchange/users/:id/faucet`, and the WebSocket `/exchange/ws`. Every POST needs `x-marketbot-intent: market-order`. See Market below.

`POST /test-order` is kept for compatibility; like the Go original it only echoes the request.

Pages: `/`, `/dashboard`, `/market`, `/providers`, `/provider-edit`, `/manual-trade`, `/incidents`, `/balances`, `/reconciliation`, `/profit`, `/orders`, `/opportunities`, `/statistics`, `/order-audit`, `/request-logs`, plus `/static/*`.

## Provider settings

The `/providers` page is the one place in this dashboard that **writes** rather than reads. It edits the `providers` table the bot builds its registry from: which venues exist, which are active, and — this is the part that is new to this service — each venue's API key, secret and host.

It still holds no exchange credentials in the sense that matters: it encrypts a key on the way in, serves only a mask (`••••••••abcd`) on the way out, and never calls an exchange. The bot is the only process that decrypts one.

- **Encryption.** AES-256-GCM under `CREDENTIALS_KEY`, stored in `providers.config` as `enc:v1:<base64(iv|tag|ciphertext)>`. **The bot needs the same key**, or it cannot read what this page writes. GCM rather than a plain cipher because the authentication tag is the point: a host or a key rewritten by someone with only database access would otherwise redirect signed orders, and instead fails to decrypt. Without `CREDENTIALS_KEY` the page still lists, adds and activates — only the credential form is disabled.
- **Nothing takes effect until the bot reloads.** `RegisterAllFromDB` reads this table once, when the registry is built. Every mutation here therefore asks the bot to rebuild it over the job queue (`providers.reload`), and the page reports whether that landed — a change saved but not delivered is shown as such rather than as a success. The rebuild is staged and swapped only on success, so a failed reload leaves the bot on the set it already had. It also resets every circuit breaker and rate limiter, which is why it is operator-initiated and not on a timer.
- **The bot falls back to its environment.** A venue with no key in the row still registers with `WALLEX_API_KEY` and friends, exactly as before this page existed. Nothing changes for a deployment that never opens it. The per-field "where is this coming from" the page shows is reported *by the bot*, because this service runs in a different container and cannot see that environment.
- **Only known codes can be added.** The bot registers a fixed set (`nobitex`, `wallex`, `tabdeal`, `bitpin`, `ramzinex`, `abanprime`); any other code is logged as unknown and skipped. Adding a venue is a Go package in the bot first and a row second. The catalogue in `src/lib/providers.js` and the switch in `marketbot/internal/provider/registration` are one contract.
- **Hosts are overrides, not the `base_url` column.** Each exchange package has its own host as a const; a value set here goes into `providers.config` and wins over it. The `providers.base_url` column is left alone and shown for reference only — three of the six values `marketbot seed` wrote named a host the bot has never called, so honouring it would have broken working venues. Aban Tether Prime is the exception: it publishes no fixed host, so it is required, and without one the bot skips the venue.
- **Deactivate, never delete.** `providers.id` is a foreign key from `provider_symbol_map` and `hedge_orders`, so there is no delete: a venue is taken out of trading by deactivating it.

## Market

`/market` is a trading screen for the exchange's own order book, the way Nobitex, Wallex or Binance show theirs: the book with depth bars, buy and sell limit-order forms, balances, market trades, and the user's open orders, history and trades, updated live over a WebSocket, with a notification for every fill. It exists to test the matching engine with real books before real users do.

- **The matching is not here.** It runs in marketbot-engine (`src/exchange`), which is the only writer of the `exchange` schema. This service validates an order, sends it on `exchange.commands.v1`, and waits (10s) for the engine's one answer on `exchange.events.v1`; the reply is whatever the engine did - resting, filled, partly filled, or refused with a reason (`insufficient_balance` and so on).
- **What an order matches against.** Other users' resting orders, and every venue's liquidity from the consolidated book, fee-inclusive - price first, users first at an equal price. A resting order fills when the consolidated book later moves across it. No fee is charged to users yet.
- **Demo or live.** In the engine's demo mode (the default) a fill against a venue's liquidity is recorded on the exchange only. In live mode (`EXCHANGE_TRADING_MODE=live` on the engine **and** `EXCHANGE_HEDGING_ENABLED=true` on the bot) the bot places it on the venue first and the user gets only what executed; with the bot's `SIMULATE_ORDERS` on, that whole path runs and nothing reaches a venue. The page shows which of these it is in (the **Mode** badge, with the reason in its tooltip), asks for confirmation before an order that would spend real money, and says in a notification whenever a venue filled less than it was asked for, and why. In live mode the dashboard waits up to 70s for the engine's answer, since it comes after real venue orders.
- **Demo users only.** The engine creates `demo` and `demo2` (10,000,000,000 Toman and 100,000 USDT each) the first time it starts with `EXCHANGE_ENABLED=true`. Two, so orders can meet user against user. The page trades as either one, and **+ Test funds** credits the selected one 1,000,000,000 Toman plus that much of the pair's coin. The API refuses to trade for, or credit, a user that is not a demo user.
- **The fill preview is an estimate** made from the book on screen, walking it the way the engine does. The engine's answer is what counts; comparing the two is half the point of the page.
- **Without Kafka** (`KAFKA_BROKERS` empty or unreachable) every other page works and the market page says why it cannot trade. Without the engine, orders answer 504 after 10s, and the page says no book has arrived.
- **Behind nginx** the WebSocket has its own `location` block, because the shared proxy snippet clears the `Connection` header an upgrade needs. The server pings every 30s so an idle socket survives Cloudflare.

To try it locally: start Postgres, Redis and Kafka from the marketbot repo (`docker compose up -d`, which also creates the topics), publish real books with `KAFKA_BROKERS=localhost:9092 go run ./cmd/test-marketstream` there, run marketbot-engine with `EXCHANGE_ENABLED=true`, then `npm start` here and open `/market`.

`src/gen` is generated from `../marketbot-contracts` by `npm run proto` and committed; never edit it by hand.

## Languages

The dashboard ships in English and Persian (فارسی) and switches without a reload, from the toggle in the sidebar footer. The choice is remembered per browser; `?lang=fa` forces one for a single visit, and a first-time visitor gets whatever their browser asks for.

- **One catalogue per language**, `web/static/locales/<code>.js`, loaded synchronously in `<head>`. They register themselves, so a third language is that file plus a `<script>` tag on each page — the switcher lists whatever registered. English is the fallback: a key missing from a translation falls back to it rather than putting a raw key on screen.
- **No page holds a user-visible string.** Static markup carries `data-i18n="key"` (or `data-i18n-html` for the few strings with an `<em>` in them, or `data-i18n-<attribute>` for a placeholder, title or aria-label); scripts call the global `t('key', { vars })`. `web/static/i18n.js` is the whole runtime.
- **Numbers, dates and plurals are locale properties, not strings.** Persian keeps Latin digits and Western grouping, because that is how Iranian exchanges print prices — but takes the Jalali calendar for dates, via `Intl`. Both are one line in `locales/fa.js`. Plural forms come from `Intl.PluralRules`, so `MarketBotI18n.plural('audit.mismatches', n)` picks a language's own buckets rather than testing `n === 1`.
- **RTL is layout, not a stylesheet swap.** `app.css` uses logical properties (`margin-inline-start`, `inset-inline-start`, `text-align: start`), so the shell mirrors from `<html dir>` alone. The handful of things that carry a direction of their own — a `buy → sell` route, an order id, the ECharts canvas — are pinned LTR in one `[dir="rtl"]` block at the foot of the file.
- **The sidebar and topbar are rendered, not copied.** `web/static/shell.js` holds the nav table and the per-page title strip, keyed by URL path the same way `src/routes/pages.js` is. A new page needs a route there and an entry here; it no longer needs a hundred lines of nav pasted into it.
- **Charts rebuild rather than get relabelled.** ECharts paints its axes and tooltips into a canvas, which a DOM sweep cannot reach, so `charts.js` rebuilds every mounted option on `marketbot:languagechange` exactly as it already did on a theme change.
- **`npm test` is the guard.** `test/i18n.test.js` fails if a locale is missing a key the English catalogue has, if a translation drops a `{placeholder}`, if a page uses a key no catalogue defines, or if a page forgets to load the runtime.

## Things that must stay in step with the bot

- **The `exchange.*` Kafka messages** are a contract with marketbot-engine, defined in `marketbot-contracts`. Change the `.proto`, then run `npm run proto` here and in the engine.
- **Redis keys and the bot-config shape** are a contract with `marketbot/internal/botbridge`. Change both together.
- **The credential envelope and the `providers.config` field names** are a contract with `marketbot/internal/provider/registration`. `src/lib/credentials.js` and that package's `credentials.go` must agree byte for byte — each pins a blob the other produced (`test/providers.test.js`, `credentials_test.go`) precisely so they cannot drift together. A change to either orphans every key already stored.
- **Fees, trade sizes and order limits are never copied here.** They come from the bot's published config. A separate fee table once drifted and the dashboard advertised profit the executor would never trade.
- **Ported calculations** — arbitrage scoring (`src/lib/arbitrage.js`), best-price projection (`src/lib/projection.js` and its SQL twin in `src/routes/opportunities.js`), verified profit (`src/lib/snapshots.js`), and the reconciliation threshold (`src/lib/reconciliation.js`) — mirror Go code in the bot. If the bot's model changes, these change with it.
- **Money columns are `NUMERIC`**, which `pg` returns as strings. `src/lib/db.js` parses them to numbers once, because the pages do arithmetic on them.
# parsexchangr-rezae
