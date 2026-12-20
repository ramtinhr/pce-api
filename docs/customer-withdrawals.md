# Customer fiat withdrawals

The frontend calls `/api/gateway/wallet/withdrawals` and its OTP and cancellation
subroutes. Its gateway forwards to `/v1/wallet/withdrawals` on this service.
Previously the customer routes were absent: only crypto withdrawal creation and
backoffice review of shared Mini App withdrawals existed. The frontend therefore
exposed an incomplete fiat withdrawal integration.

Apply `npm run migrate` before deploying the API. Migration 010 creates the shared
withdrawal table on fresh installations, preserves existing records, permits web
customers without Telegram IDs, and creates a separate withdrawal OTP store.
Existing customer SMS configuration is required; no new SMS credentials are needed.

| Method | Backend path | Result |
| --- | --- | --- |
| GET | `/v1/wallet/withdrawals` | `{ withdrawals, networks: {} }`, latest 100 owned records |
| POST | `/v1/wallet/withdrawals/otp` | `{ challenge_id, expires_in, resend_in }` |
| POST | `/v1/wallet/withdrawals` | 201 `{ withdrawal }` |
| POST | `/v1/wallet/withdrawals/:id/cancel` | `{ withdrawal }` |

All four endpoints require a customer bearer session. The frontend continues to
use the same gateway URLs. The crypto UI uses `/v1/crypto/withdrawals` separately.

OTP issuance now requires the same transaction fields as creation, excluding `code`.
Migration 015 binds each challenge to the customer, amount, recipient choice, resolved
IBAN and beneficiary; legacy phone-only challenges are invalidated. A changed request
returns `otp_intent_mismatch` without consuming the code. Obtain a new code after
changing any transaction details, including a saved account’s IBAN or holder name.
Deploy the updated customer frontend together with this API change.

Creation accepts `asset: "IRT"`, an integer decimal string `amount`, a six digit
`code`, and `recipient_type: "saved"` or `"other"`. Network is absent or null.
Saved recipients require `bank_account_id`; their current IBAN and holder name
are snapshotted after checking ownership and archive state. Other recipients
require a checksum-valid Iranian IBAN in `destination` and `beneficiary_name`.
Unknown fields and saved-account overrides are rejected.

Routes handle HTTP, the customer service coordinates use cases, repositories
own SQL, and the shared withdrawal movement function owns balance and ledger
updates used by both customer operations and backoffice review. Existing login
challenge infrastructure supplies SMS generation and throttling with an
allowlisted separate table. Withdrawal challenges never authorize login.

Code consumption, withdrawal insertion, wallet freeze and ledger insertion commit
together. Failed guesses commit their attempt counts; financial failure rolls
back code consumption so the customer can retry the same authorized request after resolving the financial failure. A successful code
cannot create a second withdrawal. Repeat creation returns a verification error;
it does not replay the original success response. Cancellation is repeatable and
only releases pending withdrawals. Database reservation triggers prevent one
withdrawal from releasing another reservation. Backoffice approval, rejection,
editing and payout continue through the existing review flow.

# Wider integration findings

The frontend's gateway allowlist is broader than the customer API. Active frontend
callers also reference `/orders`, `/orders/:id/cancel`, `/auction/:symbol`,
and `/auction/orders` (including cancellation). These customer endpoints are not
registered in this backend. They require their own customer trading contracts;
the backoffice endpoints must not be exposed as substitutes. `/trades` is also
allowlisted by the gateway but has no customer backend route. This change completes
the fiat withdrawal integration and does not implement those trading features.

The repository's architecture tests enforce independent customer/backoffice
modules and SQL-free customer services and handlers. OpenAPI tests enforce exact
parity between documented and registered backend routes. Those checks do not
prove that every frontend URL exists or that the whole codebase satisfies every
DRY/SOLID principle; the additional frontend contract gaps above remain explicit.
