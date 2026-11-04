> Source paths were updated during the module reorganization. Line references refer to the original audit snapshot.

# Architecture and financial review

Reviewed 2026-11-04, API commit `0b2a3b7`. This is a source review and local reproduction report, not a production database certification. No runtime code or schema was changed during the review.

## Verdict and scope

The code is readable and has useful tests, explicit validation and generally sound local transaction boundaries. It is a reasonable admin API foundation. Several verified correctness defects and missing financial controls should be addressed before adding custody through HD wallets.

The authoritative bot and matching-engine repositories are absent from this workspace. Their database definitions cannot be certified from this API's test fixture. The adjacent Mini App was read specifically to understand shared withdrawals and frozen balances. No production database was accessed, no credentials were read, and no production query plans or database grants were inspected.

The existing suite passed all 108 tests during the initial project walkthrough. Additional isolated PGlite experiments during this review reproduced the precision, idempotency, pooled-hold and schema-constraint issues below. These experiments did not touch an external database. PGlite uses a single connection here; this does not establish correctness under concurrent production transactions.

## How the project works

```mermaid
flowchart LR
    Web[Admin dashboard] --> API[Fastify API]
    API --> PG[(Postgres)]
    API --> Redis[(Redis prices, config, RPC)]
    Redis --> Bot[Trading bot]
    API --> Kafka[Kafka commands]
    Kafka --> Engine[Matching engine]
    Engine --> PG
    Engine --> Events[Kafka events and depth]
    Events --> API
    API --> WS[Dashboard WebSocket]
    Mini[Telegram Mini App] --> PG
```

- `src/server.js`: process startup, connections and shutdown.
- `src/app.js`: dependency injection, auth boundary, route registration, health and errors.
- `src/routes/*`: HTTP input/output. Several reporting routes also contain substantial SQL and calculations.
- `src/shared/services/users.js`, `wallets.js`, `withdrawals.js`: business rules and database access.
- `src/shared/infrastructure/bot.js`: Redis jobs for operations that need the bot.
- `src/shared/infrastructure/exchange.js`: Protobuf Kafka commands, response correlation and depth cache.
- `src/shared/infrastructure/exchangeHub.js`: WebSocket subscriptions and balance refreshes.
- `src/backoffice/services/arbitrage.js`, `projection.js`, `snapshots.js`, `missed.js`: analytical calculations, some mirrored in another service or in SQL.
- `docs/openapi.yaml`: manually maintained API contract; tests check route coverage and document validity.
- `src/gen/*`: generated contract code.

Schema ownership is distributed: bot trading tables belong to the bot; `exchange.*` belongs to the engine; admin tables belong to this API; Mini App tables belong to that service. Bank accounts and withdrawal reviews introduce additional shared records. Independent ownership is viable, but deployment compatibility and migration ordering must be explicit.

## Findings to address first

### 1. P1 — Exact balances become rounded ledger snapshots

Evidence: `src/shared/infrastructure/db.js:7` globally parses NUMERIC into JavaScript Number. `src/shared/services/wallets.js:237-256` reads the updated balances and binds them back into `available_after`, `frozen_after`, `locked_after`.

Reproduction: credit `1000000000000.12345678` USDT and then `1` USDT using WalletService with the test database. Exact SQL reads return:

```text
wallet available:   1000000000001.123456780000000000
entry after value:  1000000000001.123400000000000000
```

The wallet UPDATE remains exact and the movement deltas remain decimal strings; the demonstrated corruption is in the recorded after balances and numeric API output. Do not describe this reproduction as proof that the SQL wallet balance itself was rounded.

Fix: preserve decimals as strings through accounting reads/writes and JSON. Use SQL arithmetic or an explicit decimal implementation for monetary calculations. Migrate frontend consumers deliberately because changing the global parser affects many endpoints. Check historical after balances against exact cumulative deltas before deciding whether a repair migration is needed. Preserve original evidence when correcting accounting records.

Related confirmed input inconsistency: `amountString(0.123456789)` accepts and rounds to `0.12345679`, while the string `"0.123456789"` is rejected (`src/shared/infrastructure/exchange.js:65`). Require canonical decimal strings with explicit scale rules for financial writes.

### 2. P1 — Withdrawal reservations are mixed with unrelated frozen money

Evidence: `src/shared/services/wallets.js:30-36` lets generic admin unfreeze/debit consume any frozen amount. `src/backoffice/services/withdrawals.js:43-61` checks only aggregate frozen balance when paying or releasing a withdrawal. Mini App withdrawals, auction orders and rial offers also share `exchange.wallets.frozen` (adjacent Mini App schema and wallet service).

Reproduction: credit 200, freeze 100 for a withdrawal, create its processing record, then perform a generic admin unfreeze of 100. The withdrawal remains processing, but marking it paid fails with 409 because its reservation has disappeared. With other holds present, aggregate checks also cannot prove whose money is being consumed.

Fix: introduce identified reservations with wallet, purpose, reference, original amount, remaining amount and state. Reserve/release/consume the specific hold in the same transaction as its business record and ledger entry. Define a separate explicit procedure for overriding a hold. Reconcile aggregate frozen against active holds. A ledger reference alone is history, not an enforced reservation balance.

### 3. P1 — Exchange placement has no stable retry identity

Evidence: `src/backoffice/http/routes/exchange.js:318` accepts placement without an idempotency key; `src/shared/infrastructure/exchange.js:254,280` generates fresh command and order IDs for every request. Pending responses live only in memory.

Scenario: the engine accepts an order, but the HTTP response is lost or the API restarts. Retrying the request produces another distinct order. Engine deduplication by generated order ID cannot prevent duplicates across these retries.

Fix: persist an operator/client request key, canonical payload fingerprint, stable order/command identity and outcome. A timeout must be reported as an unknown outcome to reconcile, rather than an invitation to blindly place again. Coordinate delivery/recovery with the engine; consider an outbox for durable DB-to-message delivery. The engine implementation was unavailable, so end-to-end delivery was not tested.

### 4. P2 — Wallet idempotency omits material request fields

Evidence: `src/shared/services/wallets.js:271-281` compares only kind, user, asset and amount. It omits debit source and reference information.

Reproduction: debit 10 from available under a key; reuse that key for debit 10 from frozen. The second request is accepted as a replay of the available debit. No second debit occurs, but the API incorrectly claims the distinct request has already succeeded.

Fix: compare a documented canonical financial request fingerprint including source and business references. Decide explicitly whether reason is part of identity. Make keys mandatory for financial writes where retries are expected. The unique key and rollback handling are useful existing foundations.

### 5. P2 — Suspension and cancellation can end in partial completion

Evidence: `src/backoffice/http/routes/users.js:80-90` commits suspension before attempting Kafka cancellation. `src/shared/services/users.js:263` rejects repeating the same status transition.

If Kafka is down, suspension persists while cancellation fails. Retrying the same status request cannot finish the cancellation because it now gets an already-suspended conflict. Whether existing orders can still match while suspended requires engine inspection.

Fix: persist cancellation work as retryable work, report partial completion explicitly, and make repeated requests resume the intended operation. Review the engine's rules for resting orders and suspended users. Holding a SQL transaction open across network calls is not the fix.

## Schema assessment

Useful existing choices in `test/fixtures/exchange-schema.sql`:

- NUMERIC money columns and database checks against negative wallet balances.
- One wallet per `(user_id, asset)` with a separate unique wallet ID.
- Foreign keys for core users, wallets, orders and trades.
- Explicit status enums implemented with CHECK constraints.
- Unique contact fields and idempotency key.
- Wallet history indexes aligned with cursor pagination.

Gaps in the supplied schema, verified by inserting invalid records locally:

1. A wallet entry can reference wallet A while containing user B and a different asset. Separate foreign keys do not enforce that those fields describe the same wallet. Remove unnecessary duplicated identity or enforce a composite relationship.
2. Negative entry after balances are accepted. Add nonnegative checks, and kind/delta rules where well-defined.
3. An order with quantity 1 and filled quantity 5 is accepted; negative filled quote is accepted. Add `0 <= filled_quantity <= quantity` and `filled_quote >= 0`, then define status/quantity relationships with engine semantics.
4. Trade price and quantity have no positive CHECK in the fixture. Verify the engine source and add constraints there.

These are gaps in defense against a faulty writer, not proof that normal API requests can insert arbitrary SQL.

Bank accounts have no FK to exchange users (`src/shared/services/bankAccounts.js:29`); review history has no FK to withdrawals (`src/backoffice/services/withdrawals.js:21`); Mini App exchange links intentionally have no FK. That eases independent startup but permits orphan records. Choose migration ordering plus foreign keys, or document and enforce alternative reconciliation. Independent deployment alone does not remove the need for integrity.

The wallet ledger records per-wallet deltas and after values. It is not, by itself, a balanced double-entry journal: a credit can increase customer liabilities without an enforced balancing posting. Define how deposits, withdrawals, fees, settlement and adjustments reconcile to controlled assets and external evidence. The bot's separate provider ledger should not be assumed to cover customer liabilities.

The comment says append-only, but the reviewed DDL does not enforce immutability through permissions or triggers. Deployed grants were not inspected. Add a dedicated migration role, constrained runtime roles, and an audited correction/reversal mechanism. Verify backup restore, point-in-time recovery and reconciliation operationally.

## Indexes and query structure

Existing wallet PK, wallet-entry history indexes, order user/history index, partial open-book index, trade symbol/user indexes and session token PK are reasonable starting points. There is no evidence here to justify indexing every foreign key or every filter indiscriminately.

Candidates below must be checked against deployed indexes, data distribution, actual workload and `EXPLAIN (ANALYZE, BUFFERS)` on a representative safe database:

| Query | Candidate / change | Evidence and limit |
|---|---|---|
| Admin withdrawal queue by status, newest first | `(status, created_at DESC, id)` | API query in `withdrawals.js:40`; Mini App source defines only `(user_id, created_at DESC)`. |
| All withdrawals newest first | `(created_at DESC, id)` if this is a frequent large query | A status-leading index does not automatically solve the unfiltered ordering workload. |
| A customer's wallet entries filtered by asset | `(user_id, asset, id DESC)` | Existing `(user_id, id DESC)` is good for unfiltered history; add only if asset filtering is costly. |
| Symbol candles over time | `(symbol, executed_at)` on exchange trades | Existing symbol/seq index serves latest trades, while candles filter executed_at. |
| All customers newest first | `(created_at DESC, id)` | Status-leading index helps status-filtered cases; inspect plans for the unfiltered list. |
| Open orders by user and symbol | Partial `(user_id, symbol, created_at DESC)` for open/partial | Existing user/history index may already suffice for small per-user histories. |
| Review history by withdrawal | `(withdrawal_id, id DESC)` | Useful when adding a history/reconciliation query; no need to add solely for the insert path. |
| `%term%` customer/destination search | Exact ID/phone lookups first; targeted trigram indexes if needed | Normal B-tree indexes do not generally solve substring ILIKE. Avoid adding a GIN index to every field without measurement. |

Confirmed query design problem: `src/backoffice/http/routes/profit.js:186-207` loads all matching snapshot groups and rows, aggregates/sorts in memory, and only then applies the requested limit. Selecting 50 does not limit database work. Select the newest group IDs in SQL before fetching rows and computing totals.

Other issues: deep OFFSET pagination gets progressively more expensive; use stable cursors for growing histories. `users.list` returns total=0 on an empty offset page because total comes only from returned window-count rows (`src/shared/services/users.js:195-202`). Several UUID lookups cast the column to text; validate input and compare the UUID column directly where appropriate. Broad reports need time windows, bounded work and possibly rollups. An index cannot compensate for fetching all history into the application.

## Code cleanliness and transaction handling

Good foundations: an injectable app builder, small named modules, mostly parameterized SQL, whitelisted dynamic sorting, transactions on one checked-out connection, conditional balance updates, rollback on ledger failure, and explicit error statuses. An ORM or a full rewrite is not required to improve this code.

Problems to improve:

- HTTP routes mix SQL, orchestration and business calculations. Move substantial reporting queries into focused query modules; keep financial commands in domain services. Withdrawal logic currently implements a second money-movement path alongside WalletService. Consolidate the accounting primitive while preserving exact decimals and specific hold behavior.
- Monetary validation and asset/network policy are duplicated across repositories. Define versioned shared contracts or parity tests. Specify scale per asset, network identity and fee policy before adding chain units; a universal eight-decimal input limit is not a complete custody model.
- Migrations run from runtime code and schema ownership is split. Add versioned migration history, deployment ordering and compatibility checks. CREATE IF NOT EXISTS does not upgrade an existing table to every edit made to its CREATE statement.
- PGlite tests cover serial SQL behavior, not competing database clients. Add real Postgres tests with two or more connections for duplicate writes, simultaneous debit, closure vs credit, review vs cancellation, and lock ordering across services.
- `AuthStore.setPassword` updates the password and deletes sessions in separate committed statements (`src/backoffice/services/auth.js:239-244`). If deletion fails, the new password can coexist with old sessions. Make invalidation atomic and review concurrent login/reset behavior as well.
- The pool sets no explicit connection or statement/lock timeouts (`src/shared/infrastructure/db.js:14`). Configure bounds appropriate to HTTP latency and transaction size. Review DB-side settings before assuming none exist.
- Every authenticated admin gets every protected operation (`src/app.js:124`). A request intent header is not permission. Define roles, sensitive-action reauthentication and approval separation for custody and large payouts.
- User and wallet status history mainly lives in mutable rows and application logs; withdrawal review provides a stronger transactional audit model. Extend immutable business audit events with stable actor identity where required.
- Unexpected server errors expose `err.message` to clients (`src/app.js:79-82`). Return a generic server error and correlation ID while retaining details in controlled logs.
- README's claim that only the bot decrypts stored credentials is inaccurate: `providerView` decrypts to generate a mask (`src/backoffice/services/providers.js:227`). AES-GCM is present, but this API process has decryption capability. Do not reuse that credential-key design as an HD signing boundary.

## Before HD wallets

An internal customer wallet row represents an accounting balance. An HD wallet adds derivation, signing and blockchain settlement. It must not turn the dashboard API into an unrestricted signer.

First fix exact money, retry identity, reservation ownership, migration ownership and core accounting constraints. Then design explicit tables and services for assets/networks, derivation allocation, deposit addresses, observed chain transfers, confirmations/reorganizations, ledger posting identities, payout intents/attempts, fees and signing policy. Store derivation allocations uniquely and allocate them atomically; keep seed/private signing material out of the admin API and ordinary customer tables. Exact chain representation must be selected for the networks supported.

Define these invariants before implementation:

1. One external deposit event credits the ledger at most once, including replay and restart.
2. A reorganization has a defined accounting reversal policy.
3. One withdrawal intent cannot create multiple economic payouts after a timeout or crash.
4. Active reservations equal the balances reserved for their purposes.
5. Every customer balance is reproducible from exact ledger postings.
6. Customer liabilities reconcile to controlled assets with explicit pending settlement and fee accounts.

Recommended work order: precision and existing-data assessment; request identity and holds; constraints and migrations; concurrency/recovery tests and permissions; measured indexing; HD architecture and a small network-specific implementation.

## How to learn and maintain this system

Trace one vertical flow at a time: route → validation → service → SQL/transaction → ledger/audit → response. Start with credit/debit, then withdrawal request/review/cancel, then order placement and timeout recovery. For each flow write down its owner, inputs, exact units, invariant, lock order, retry identity and failure outcomes. Use those notes to derive tests. This teaches the system more reliably than reading files alphabetically.

A full database sign-off still needs the deployed schema including indexes/constraints/grants, engine and bot migrations and writers, representative query plans and table sizes, and backup/recovery evidence. The source findings above are actionable without waiting for those artifacts.

References: PostgreSQL documents [exact numeric types](https://www.postgresql.org/docs/current/datatype-numeric.html), [multicolumn indexes](https://www.postgresql.org/docs/current/indexes-multicolumn.html), [EXPLAIN](https://www.postgresql.org/docs/current/using-explain.html), and [trigram search indexes](https://www.postgresql.org/docs/current/pgtrgm.html). Check the documentation for your deployed major version when planning changes.

## Follow-up: decimal fix

The API now preserves NUMERIC strings by default; wallet outputs and snapshots
use exact SQL text values, fractional numeric write inputs are rejected, and
legacy approximate reporting opts in explicitly. `npm run --silent audit:ledger`
assesses snapshots, totals and wallet identity using a read-only consistent
snapshot. See README's exact-accounting section for the changed API contract and
exit codes. Local connection assessment returned ECONNREFUSED; historical
production records have not been assessed or corrected. Other findings above
remain separate work items.

## Follow-up: request identities and protected reservations

Financial movements/reviews now have required durable request keys and full
payload fingerprints. Exchange placements persist command/order identities
before dispatch and retain unknown outcomes without automatic resubmission.
Withdrawal and new administrative reserves have identified ownership enforced
through ledger triggers and deferred wallet coverage checks, including protection
against independently deployed older writers. Existing engine order locks and
legacy order-hold protocols are unchanged. See README for migration/adoption,
client requirements, response polling and remaining recovery limits. Dashboard
clients in the adjacent marketbot-web repository were updated in the same work.
