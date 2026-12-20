# Customer bank payments

The API owns payment records and wallet settlement. The frontend never receives
provider credentials. Existing Mini App payment records remain independent;
these routes fund the main project's authenticated exchange customer.

Run `npm run migrate` before deploying the API (migration 007), then deploy the
frontend. Set these server-side variables on the API:

```
PAYMENT_PROVIDER=payment_intents
PAYMENT_API_URL=<Payment Hub base URL>
PAYMENT_API_KEY=<application API key>
PAYMENT_API_SECRET=<application API secret>
PAYMENT_RETURN_URL=https://<main-frontend-domain>/wallet
```

In local development, an empty PAYMENT_RETURN_URL defaults to
`http://localhost:3001/wallet`. Set it explicitly if your frontend uses another
host or port. Production requires an explicit HTTPS URL.

Leaving PAYMENT_PROVIDER empty disables new checkouts. Register the API receiver
`https://<api-domain>/v1/payments/webhook/payment_intents` as the Hub application's
webhookUrl, grant `payment-intents`, allow `kaino_deposit`, and add the exact API
origin to the Hub's `HUB_WEBHOOK_ALLOWED_ORIGINS`. Save the application's apiSecret
as PAYMENT_API_SECRET; the old PAYMENT_WEBHOOK_SECRET is no longer used.
Production PAYMENT_API_URL must use HTTPS. Synchronize backend clocks.

API requests include X-Api-Key and fresh X-Hub-Timestamp, X-Hub-Nonce and
X-Hub-Signature headers. HMAC-SHA256 signs the method, exact request path,
timestamp, nonce and SHA256 of the transmitted body, separated by LF.
Webhooks authenticate X-Hub-Timestamp and X-Hub-Signature over timestamp + dot +
raw JSON bytes, using the same application secret, within a 300-second window.
The signed event's data.id locates the saved payment. Each delivery triggers a
signed authoritative lookup; event status and metadata never establish credit.
Existing permanent wallet receipts prevent repeated deliveries from crediting twice.
No event inbox is maintained: reconciliation failures return non-2xx for retries,
and the background sweep recovers unresolved payments.

The browser returns to the configured wallet URL with a local payment UUID.
The API matches the stored intent ID, method, IRR currency and exact amount;
only `succeeded` establishes payment. `paid` remains unresolved.

## Customer contract

All customer routes require a customer Bearer session and derive ownership from it:

- `GET /v1/payments/config`: limits, available provider IDs and default provider.
- `POST /v1/payments`: `{amount: "10000", provider?: "payment_intents"}` plus
  `Idempotency-Key`. Amount is a whole Toman string, 10,000–100,000,000.
  At most 20 new payments per account per hour; retries do not consume another slot.
  Returns `{payment: {id, amount, provider, status, url, created_at}}`.
- `GET /v1/payments`: `{payments: [...]}` (latest 100 owned payments).
- `GET /v1/payments/:id`: owned payment status.
- `POST /v1/payments/:id/confirm`: verify remotely and retry any outstanding credit.

States: creating → pending → verified → paid, or pending → failed/cancelled.
Unknown provider responses remain pending. A durable local UUID is saved before
checkout creation and used as the provider idempotency key. Retrying an uncertain
creation uses that identity. Reusing a key with a different amount/provider is a
409. The frontend persists user-scoped retry keys across timeouts and reloads.

Verified payments survive wallet errors. WalletService uses a permanent financial
receipt and ledger key `payment:<uuid>`; a crash after wallet commit but before
marking the payment paid recovers without another credit. An API background sweep
rechecks five unsettled payments per minute, oldest attempt first; customer checks
and webhooks also reconcile. Webhooks return 503 while verification is pending so
the Hub can retry with backoff. Multiple API processes may recheck a payment;
provider creation and wallet posting must remain idempotent.

## Diagnosing gateway failures

Every Hub call emits structured `payment.gateway` logs at info level: `started`
and `completed`, or `failed` at warn level. Filter by `paymentId` (the local payment
UUID); `callId` pairs a single outbound request with its outcome. Entries include
operation, HTTP method, endpoint template, signing timestamp, body SHA256, duration,
HTTP status, and recognized intent status. Creation includes the stable idempotency
key and Rial amount. `payment.checkout`, `payment.verification`, and `payment.credit`
trace checkout persistence, verification outcomes, and wallet settlement. A credit
start without completion can be retried safely using the permanent wallet receipt.
Use `LOG_LEVEL=info` or lower to retain successful calls. These are server process
logs; retention depends on your deployment log collector. They are not a durable
payment audit inbox. Raw request/response payloads and signing headers are omitted.

Customer API error logs include `err.paymentGateway` for failed Hub calls:
`operation` (`create`, `confirm`, `read`), `reason` (`http_error`, `timeout`,
`network_error`, `invalid_response`), the upstream HTTP status when available,
and an allowlisted transport error code when available. These fields are for
server logs only; the customer response remains `gateway_unavailable`.
Credentials, upstream bodies, URLs and raw exception messages are not logged.

For HTTP 401 check the application key, secret, signatures and clock; for 403 check capabilities; for 404 check
`PAYMENT_API_URL` (the adapter appends `/api/v1/payment-intents`). For connection
or DNS failures check connectivity from the API container to the Hub; localhost
inside the container refers to that container. For HTTP 5xx inspect Hub logs at
the same time. For invalid responses verify the Hub endpoint returns a JSON
object. Retry creation with the original Idempotency-Key after resolving the
failure so the stored payment identity is reused.

## Adding a provider

Implement the port documented in `src/shared/infrastructure/payments/providers.js`:
`name`, `configured`, `request({authority, amountToman, callbackUrl})` returning
`{ref,url}`, and `verify({ref,amountToman})` returning `{paid:true}` only after
strict authoritative verification, `{paid:false,cancelled}` for terminal failure,
or `{unclear:true}` for uncertainty. Register the adapter in loadPaymentSettings.
Each adapter owns unit conversion, credentials and upstream protocol. Retain old
adapters/configuration while their payments remain unsettled. PaymentRepository
owns persistence, Payments coordinates use cases, WalletService owns ledger writes.
Provider-specific webhook receivers authenticate their notification then call
Payments.notify with the persisted provider and reference. Never pass user IDs or
provider success claims through as trusted payment evidence.

The Payment Hub contract follows the Mini App adapter: POST
`/api/v1/payment-intents`, POST `/{id}/confirm`, GET `/{id}`, signed application authentication,
`kaino_deposit`, Toman × 10 as exact Rial strings. The only accepted success status is `succeeded`. Verify those response shapes against a paid sandbox intent
before enabling live deposits. No live gateway transaction or deployment was run.

Verification: `node --test test/payment-intents.test.js test/payments.test.js`,
`npm run docs:check`; frontend `npm test`, `npm run test:gateway`,
`npm run typecheck`, `npm run build`. PGlite verifies SQL/recovery paths but does
not replace concurrent multi-process PostgreSQL deployment tests.

## Remaining integration validation

The supplied connection guide (8 November 2026) describes Ozone in its example;
this adapter supports only `kaino_deposit`. It currently calls confirm before GET
on every verification. The guide describes Kaino as using a dedicated provider
callback and verify flow: confirm support must be checked against the actual Hub.
A rejected confirm prevents the GET lookup in the current adapter.

The receiver does not persist/deduplicate event IDs or record unknown event types.
It reconciles every authenticated event through the saved intent mapping instead.
An event arriving before that mapping receives a retryable non-2xx response.
Creation retries reuse a stable key, but outbound creation is not serialized across
concurrent API processes. These differences from the guide require validation;
passing local tests does not establish a complete live provider integration.
