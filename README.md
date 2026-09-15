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
| secret | `API_ENV` | this service's `.env` — see `.env.example` (`PORT`, `DB_*`, `REDIS_*` matching the bot, `API_DOMAIN`, `BASIC_AUTH_*`) |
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

**Manual trade** (`/manual-trade`): `GET /manual-orders/config`, `POST /manual-orders/quote`, `POST /manual-orders`, `POST /manual-orders/:id/cancel` (all run inside the bot), and `GET /manual-orders`, `/manual-orders/:id` (Postgres). Placing and cancelling require the header `x-marketbot-intent: manual-order` — a header another origin cannot send without a CORS preflight, which is what stops a cross-site form riding the browser's cached basic-auth credentials. Placing also needs `MANUAL_ORDERS_ENABLED=true` **on the bot**, and the preview's `expected_avg_price` / `expected_quantity`; the bot re-routes against live balances and answers 409 if the books moved past the tolerance.

`POST /test-order` is kept for compatibility; like the Go original it only echoes the request.

Pages: `/`, `/dashboard`, `/manual-trade`, `/incidents`, `/balances`, `/reconciliation`, `/profit`, `/orders`, `/opportunities`, `/statistics`, `/order-audit`, `/request-logs`, plus `/static/*`.

## Things that must stay in step with the bot

- **Redis keys and the bot-config shape** are a contract with `marketbot/internal/botbridge`. Change both together.
- **Fees, trade sizes and order limits are never copied here.** They come from the bot's published config. A separate fee table once drifted and the dashboard advertised profit the executor would never trade.
- **Ported calculations** — arbitrage scoring (`src/lib/arbitrage.js`), best-price projection (`src/lib/projection.js` and its SQL twin in `src/routes/opportunities.js`), verified profit (`src/lib/snapshots.js`), and the reconciliation threshold (`src/lib/reconciliation.js`) — mirror Go code in the bot. If the bot's model changes, these change with it.
- **Money columns are `NUMERIC`**, which `pg` returns as strings. `src/lib/db.js` parses them to numbers once, because the pages do arithmetic on them.
# parsexchangr-rezae
