# Customer portal P2P

The customer portal `/p2p` page uses the same `miniapp_rial_offers` and
`miniapp_p2p_payments` records as the Mini App. Both use the `miniapp_rial`
transaction advisory lock and `miniapp_p2p_resolve` settlement function. They must
point to the same database. No frontend repository imports from the Mini App.

Before deploying these API routes, run `npm run migrate` in marketbot-api.
Migration `006_customer_p2p` creates the shared schema when the Mini App has not
initialized it yet and is compatible with existing Mini App records. Deploy the
API before the frontend. No live migration or deployment was run during development.

Customer routes live under `/v1/p2p`, require the existing customer Bearer session,
and derive ownership exclusively from that session:

- `GET /market`: latest 100 available requests from other users, newest first; excludes reserved or underfunded requests. Returns only ID, remaining amount and creation time; bank details are disclosed after reservation.
- `GET /orders`: own P2P receive requests.
- `POST /orders`: `{amount, description}`, with a durable `Idempotency-Key`.
- `POST /orders/:id/cancel`: cancel when no payment remains pending.
- `GET /payments`: own reservations, receipts and settlement history.
- `POST /reserve`: `{amount}`; exclusively reserve one or more matching requests
  for two minutes. Insufficient supply rolls back the entire selection. Retrying
  returns the current selection without extending expiry.
- `POST /payments/:id/receipt`: payer uploads `{receipt, reference}` before expiry.
- `POST /payments/:id/confirm`: receiver confirms actual bank receipt.
- `POST /payments/:id/dispute`: receiver sends payment to the admin review queue.

Amounts are positive whole Toman strings, with Persian/Arabic digits accepted.
Descriptions are required and at most 120 characters. Placement checks the active
wallet and freezes the full amount with ledger entries. The bank payment itself
happens outside the application. The payer uploads a separate receipt per recipient
(PNG/JPEG/WebP up to 530,000 bytes). A receipt alone does not create wallet credit.
Confirmation or admin approval transfers escrow to the payer; admin rejection
returns escrow to the receiver. All wallet changes and status updates are atomic.

Customer operations sweep expired reservations and overdue confirmations. The
Mini App worker also sweeps periodically. After 30 minutes without confirmation,
the existing backoffice P2P review queue takes over; that queue can recognize
overdue receipts independently of the worker. Funds are never automatically paid.

The frontend gateway permits only the customer operations, keeps the customer
Bearer token in its HttpOnly cookie, enforces same-origin writes, forwards the
placement idempotency key and blocks backoffice review paths. Placement retry
keys survive reloads through the existing user-scoped funding helper. Demo mode
is read-only and makes no real financial requests.

Verification: `node --test test/p2p.test.js`; frontend `npm test`,
`npm run test:gateway`, `npm run typecheck`, and `npm run build`.
Financial SQL tests use PGlite and do not replace multi-process PostgreSQL load tests.

## Engine allocation

P2P reservations now go through marketbot-em's dedicated P2P module, separate
from its spot order book. The API validates the request and queues a durable
`marketbot_p2p_commands` row; the engine allocates and records the result in one
transaction. There is no local matching fallback. The public request/response
shape and receipt/confirmation flow are unchanged. Commands expire after ten
seconds; timeout returns `503` with `p2p_engine_unavailable` and cancels a pending
command so it cannot allocate later. A committed result wins a timeout race.

Roll out in this order: apply API migration `008_p2p_engine_commands` with
`npm run migrate`, start marketbot-em with `P2P_ENABLED=true` against the same
database, then deploy the updated API and Mini App. The engine installs the
allocation routine; API migrations own the shared command table. Spot exchange
trading need not be enabled. Existing P2P offers, escrow, receipts and payments
remain valid. Old app instances coordinate through the same advisory lock during
rollout; after rollout only the engine allocates. Receipt/confirmation and
backoffice settlement remain in their existing services for this step.
