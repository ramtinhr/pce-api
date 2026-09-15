# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

The API and dashboard for **MarketBot** (the Go trading bot in the sibling `marketbot` directory). It was extracted from the bot so the bot only trades. It holds no exchange credentials and never places an order: it reads what the bot writes to Postgres and Redis. See `README.md` for the data sources and endpoint list.

```bash
npm install
npm start          # PORT (default 8080), reads .env - same variable names as the bot's
npm run dev        # node --watch
npm test           # node:test, no Postgres/Redis needed
```

This repo owns its whole delivery: `Dockerfile`, `docker-compose.yml` (local), `docker-compose.prod.yml` (api + nginx + certbot), `deploy/nginx/`, and `.github/workflows/{ci,deploy}.yml`. Postgres and Redis belong to the bot's deployment on the same host and are reached on localhost over the host network; nothing here defines or manages them.

## Architecture

- `src/app.js` builds the Fastify app around injected `pg`/`redis` clients (tests pass fakes); `src/server.js` owns connections and shutdown.
- `src/routes/*` are the `/api/v1` handlers plus `pages.js`. Every error is `{"error": "..."}`, the shape the pages read.
- `src/lib/*` holds the ported logic and the Redis readers.

**Response shapes are the Go API's, field for field**, because the pages in `web/` were written against it and were moved unchanged. When changing a handler, keep field names, `omitempty` behaviour (`src/lib/models.js`) and number types. Money columns are `NUMERIC`, which `pg` returns as strings; `src/lib/db.js` parses them once, and the pages do arithmetic on them.

**Nothing about fees, trade size or order limits is defined here.** They come from the bot's config snapshot in Redis (`BotClient.config()`, key `marketbot:bot:config`). A dashboard fee table once drifted from the executor's and advertised profit the bot would never trade. If a page needs another sizing or fee figure, add it to the bot's `internal/botbridge` snapshot rather than copying it here.

**Exchange calls run inside the bot.** `/providers`, `/order-audit` and `/arbitrage-executions/trade-report` push a job to `marketbot:rpc:requests` and wait on `marketbot:rpc:response:<id>` (`BotClient.call`). Validate input before pushing a job: each audit job spends the same per-provider rate limit trading uses. When the bot is not publishing, these and config-dependent endpoints answer 503; database-backed endpoints keep working.

The Redis keys and payloads are a contract with `marketbot/internal/botbridge`, and a few calculations mirror Go code there — route scoring (`src/lib/arbitrage.js`), best-price projection (`src/lib/projection.js` plus its SQL in `src/routes/opportunities.js`, which must change together), verified-profit snapshot diffs (`src/lib/snapshots.js`), and the reconciliation threshold (`src/lib/reconciliation.js`). Change them in step with the bot.

Pages are served by explicit routes in `src/routes/pages.js`, never by serving `web/` wholesale: a new page needs an entry there, the `.html` file, and a link from `dashboard.html` pointing at the route (not the filename). Pages call the API with same-origin `/api/v1/...` paths.

## The statistics page

`/statistics` (`web/statistics.html`) is built on two shared front-end pieces rather than per-chart option objects:

- `MarketBotUI.providerColor` in `web/static/app.js` is the **single provider colour mapping** for the whole dashboard. Slots are claimed in sorted order of provider code, so colour follows the venue and never its rank — filtering one out of a chart must not repaint the others. The eight slots are validated for colour-vision deficiency in both themes *in that order* (worst adjacent pair: CVD ΔE 9.2 light / 9.4 dark), so the ordering is the safety mechanism, not decoration: re-run the check before reordering or adding a slot. None of them is a status colour — `--green`/`--red`/`--amber` mean bid, ask, profit, loss and warning everywhere else here, and a venue painted green would read as a direction.
- `web/static/charts.js` owns all chart chrome (axes, tooltips, legends, the bid/ask series pair, table views) and rebuilds every option on `marketbot:themechange`, since a canvas can't inherit a CSS variable.

Prices on that page are **fee-inclusive by default**, and this is the point of the page rather than a display preference. A raw bid/ask crossing between two venues is not an opportunity — venues quoting the same asset cross constantly by far less than the ~0.5% round trip costs — so the charts plot `ask * (1 + buyFee%)` against `bid * (1 - sellFee%)`, the same two expressions `arbitrage.profitPctOf` scores routes with. That makes a crossing on the chart mean the same thing as an opportunity in the bot, and it is what the shaded bands mark. Fees are a percentage of each leg's traded value, so those per-unit figures are independent of order size; size decides whether a quote is *reachable*, which is checked separately against the venue's own `min_order_qty` (a top-of-book size of zero is "depth unknown", never an empty book, so it is allowed through). A raw-quote toggle exists, and says on the chart that crossings there are not opportunities.

For the same reason the opportunities chart defaults to **real** detections only: `placeable === true && net_profit > 0`. Both halves are load-bearing — a row's *scored* edge clearing `MinProfitPct` does not make its net positive, since the net is computed at the projected size where walking the book can cost more than the edge was worth; and an order below a venue's minimum is arithmetic, not an opportunity. The count of what the filter holds back is always shown rather than silently dropped. The threshold panel deliberately ignores that filter and always plots both curves, because the gap between all detections and real ones is its entire subject.

The threshold panel's measure selector answers four different questions off the same sweep, one unit per axis and never two: **Profit** plots net kept with gross behind it, so what a threshold *earns* is visible next to what survives its fees (on this bot's numbers gross runs several times net — the ~0.55% round trip is most of a typical spread); **Per trade** is the same pair divided by the trade count; **Volume** is the base asset the buy legs would have moved, in USDT; **Capital** is what they would have tied up, in Toman. Whichever is plotted, hovering a threshold reports all of them plus return on capital, because profit without the volume and capital behind it does not say whether a setting is worth using. Volume and capital sum the same way profit does and carry the same caveat — one standing spread is detected repeatedly, so a total is an upper bound, not a plan.

Three deliberate constraints on the charts. There is **no dual-axis chart anywhere** — the threshold panel is two plots sharing an x-axis because Toman and USDT have no common scale, and aligning two of them on one plot invents a correlation that isn't in the data. Opportunities are drawn as **points, not lines**, because a detection is an event: a line between two detections minutes apart draws a spread that was never measured. And **every chart ships a table view**, which is both the accessibility path and the required relief for the two provider hues that fall under 3:1 contrast on the light surface.

ECharts is vendored at `web/static/lib/echarts.min.js` (the `lib/` name dates from the Go repo, whose `.gitignore` drops `vendor/`). It is checked in rather than loaded from a CDN: the exchanges are geo-blocked and the browser may have no more internet than the bot does, and a chart that only renders with CDN access is blank exactly when someone is diagnosing something.
