# Jobs and queues

Run the API and worker from the same release. The API commits instructions in PostgreSQL. The worker publishes due job IDs through BullMQ to Redis and claims them with a two-minute database lease. A job that loses its lease cannot acknowledge a new owner's attempt. An interruption may repeat delivery. Ledger writers use a permanent idempotency key and check the original instruction on replay.

## Deployment

1. Install the pinned dependencies with `npm ci`. Apply migrations through 036 with `npm run migrate`. Use the migration connection and set `DB_RUNTIME_ROLE=marketbot_api_runtime` to refresh restricted grants. Run the services with the runtime connection.
2. Use the same Redis database, PostgreSQL database, payment settings, SMS templates and `CUSTOMER_AUTH_SECRET` on both services. Configure a secret of at least 32 characters. Use a distinct Redis database per environment. BullMQ uses the prefix `pce-jobs-v1`. Use Redis 7 with no eviction. Redis holds delivery IDs. The database recovers unclaimed work after a Redis interruption.
3. Production Compose starts `api` and `worker` from the same image. Both use the existing host Redis and database. If crypto payouts are configured, give the worker the same private signer socket mount and user permissions used by the existing dispatcher. The worker exposes no HTTP port. Its local health check requires a recent successful database and Redis poll.
4. For local development start Postgres and Redis, run migrations, then run `npm run worker` alongside `npm run dev`. Keep the console SMS provider restricted to local development since it prints test credentials.
5. Deploy the dashboard and customer portal with the API. Reload both Nginx templates for guest identity uploads. Verify a fresh worker heartbeat in Diagnostics → Jobs & queues. Test an OTP using a controlled number before opening traffic. A queued response confirms acceptance only.
6. Before rollback, stop new financial submissions and reconcile open jobs. Never run old synchronous settlement code alongside pending queued settlements. Keep the compatible worker until the backlog is drained. Preserve PostgreSQL jobs, migration history and financial request receipts.

## What runs where

| Operation | Execution and recovery |
|---|---|
| Login, registration, withdrawal, cash pickup, cash sale and guest SMS | The challenge and encrypted delivery instruction commit together. The sender checks expiry and consumption before each attempt. Financial codes have dispatch priority. The code is removed at completion or terminal failure. A timeout may deliver the same code twice. |
| SMS failover | Optional `SMS_FALLBACK_PROVIDER` accepts `kavenegar` or `smsir`. Supply approved login and withdrawal templates for each provider. Attempts alternate among configured providers for the flow. Three attempts maximum, subject to expiry. A provider acceptance is not a handset delivery receipt. |
| Gateway wallet top-up | Checkout creation returns the redirect synchronously. Customer confirmation and authenticated webhooks enqueue verification. The worker checks the authoritative gateway, credits only verified payments, and recovers pending checkouts missed by callbacks. The portal polls the saved payment. Pending checks run at one-minute intervals. An unresolved payment after a day needs review. A late authenticated webhook can wake it. |
| Admin wallet credit | POST credit returns HTTP 202 and job_id. Each request key maps to one credit instruction. The worker rechecks the account and applies the ledger credit with a stable key. Never submit the same credit with a new key to recover an unknown outcome. |
| Bank withdrawal | OTP verification and fund reservation are synchronous. Approval stays manual. The operator makes and verifies the external payment first. Recording paid queues the debit and review history with HTTP 202. This worker never initiates a bank transfer. While settlement is outstanding another paid or reject action is blocked. |
| Crypto withdrawal | Existing custody queue retains its signed transaction identity, leases, backoff and independent chain confirmation. The worker hosts the dispatcher. Its timeline is read-only. Reconcile attention states with custody before further action. |
| Warehouse receipts and cash sale credits | Manual identity, receipt, OTP, inventory and wallet posting stay in one transaction at handover. Splitting them would permit a partially completed handover. |
| Other synchronous operations | OTP validation, holds, debits, cancellation, trade admission, crypto transfer proof checks and credit decisions keep their transactional checks. Exchange orders already use the engine's own messaging and reconciliation. |
| Maintenance | Hourly cleanup removes challenge rows older than a day, terminal SMS job history after seven days and completed or cancelled non-SMS jobs after 90 days. Failed financial records remain available. A daily read-only ledger audit reports findings without making corrections. Run `npm run audit:ledger` with authorized database access to investigate. |

## Operations

Administrators can open `/jobs`, filter by queue or state and search by job ID or reference prefix. The chart buckets the latest completed and failed job states by UTC hour and displays them in local time. Counts and worker health are global. The register follows the filters. Live refresh can be paused without stopping processing. Provider totals count accepted and failed attempts in the last day.

Trace displays the latest 100 transitions, attempt times, sanitized error codes, provider and operator where applicable. No phone, OTP, document, signing intent or financial instruction is exposed. Retry is limited to failed financial and maintenance jobs. Inspect the ledger and provider outcome first. Retry uses the stored instruction and records the operator. A failed OTP requires a fresh challenge. No manual resend, arbitrary job creation, purge, force-complete or crypto rebroadcast is exposed.

If a worker is offline check the Compose worker logs, runtime grants, Redis connectivity and database health. During an outage jobs remain in PostgreSQL and OTPs can expire. Never disable verification to work around an outage. Restart the compatible worker and check the trace before repeating a transaction.
