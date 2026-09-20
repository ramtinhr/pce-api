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

`POST /test-order` is kept for compatibility; like the Go original it only echoes the request.

Pages: `/`, `/dashboard`, `/providers`, `/provider-edit`, `/manual-trade`, `/incidents`, `/balances`, `/reconciliation`, `/profit`, `/orders`, `/opportunities`, `/statistics`, `/order-audit`, `/request-logs`, plus `/static/*`.

## Provider settings

The `/providers` page is the one place in this dashboard that **writes** rather than reads. It edits the `providers` table the bot builds its registry from: which venues exist, which are active, and — this is the part that is new to this service — each venue's API key, secret and host.

It still holds no exchange credentials in the sense that matters: it encrypts a key on the way in, serves only a mask (`••••••••abcd`) on the way out, and never calls an exchange. The bot is the only process that decrypts one.

- **Encryption.** AES-256-GCM under `CREDENTIALS_KEY`, stored in `providers.config` as `enc:v1:<base64(iv|tag|ciphertext)>`. **The bot needs the same key**, or it cannot read what this page writes. GCM rather than a plain cipher because the authentication tag is the point: a host or a key rewritten by someone with only database access would otherwise redirect signed orders, and instead fails to decrypt. Without `CREDENTIALS_KEY` the page still lists, adds and activates — only the credential form is disabled.
- **Nothing takes effect until the bot reloads.** `RegisterAllFromDB` reads this table once, when the registry is built. Every mutation here therefore asks the bot to rebuild it over the job queue (`providers.reload`), and the page reports whether that landed — a change saved but not delivered is shown as such rather than as a success. The rebuild is staged and swapped only on success, so a failed reload leaves the bot on the set it already had. It also resets every circuit breaker and rate limiter, which is why it is operator-initiated and not on a timer.
- **The bot falls back to its environment.** A venue with no key in the row still registers with `WALLEX_API_KEY` and friends, exactly as before this page existed. Nothing changes for a deployment that never opens it. The per-field "where is this coming from" the page shows is reported *by the bot*, because this service runs in a different container and cannot see that environment.
- **Only known codes can be added.** The bot registers a fixed set (`nobitex`, `wallex`, `tabdeal`, `bitpin`, `ramzinex`, `abanprime`); any other code is logged as unknown and skipped. Adding a venue is a Go package in the bot first and a row second. The catalogue in `src/lib/providers.js` and the switch in `marketbot/internal/provider/registration` are one contract.
- **Hosts are overrides, not the `base_url` column.** Each exchange package has its own host as a const; a value set here goes into `providers.config` and wins over it. The `providers.base_url` column is left alone and shown for reference only — three of the six values `marketbot seed` wrote named a host the bot has never called, so honouring it would have broken working venues. Aban Tether Prime is the exception: it publishes no fixed host, so it is required, and without one the bot skips the venue.
- **Deactivate, never delete.** `providers.id` is a foreign key from `provider_symbol_map` and `hedge_orders`, so there is no delete: a venue is taken out of trading by deactivating it.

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

- **Redis keys and the bot-config shape** are a contract with `marketbot/internal/botbridge`. Change both together.
- **The credential envelope and the `providers.config` field names** are a contract with `marketbot/internal/provider/registration`. `src/lib/credentials.js` and that package's `credentials.go` must agree byte for byte — each pins a blob the other produced (`test/providers.test.js`, `credentials_test.go`) precisely so they cannot drift together. A change to either orphans every key already stored.
- **Fees, trade sizes and order limits are never copied here.** They come from the bot's published config. A separate fee table once drifted and the dashboard advertised profit the executor would never trade.
- **Ported calculations** — arbitrage scoring (`src/lib/arbitrage.js`), best-price projection (`src/lib/projection.js` and its SQL twin in `src/routes/opportunities.js`), verified profit (`src/lib/snapshots.js`), and the reconciliation threshold (`src/lib/reconciliation.js`) — mirror Go code in the bot. If the bot's model changes, these change with it.
- **Money columns are `NUMERIC`**, which `pg` returns as strings. `src/lib/db.js` parses them to numbers once, because the pages do arithmetic on them.
# parsexchangr-rezae
