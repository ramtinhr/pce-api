# Strix findings: local remediation

The interrupted assessment `source-api_53f7` reported three hardening gaps. Its
source snapshots, findings, resume state and lab have been preserved. These fixes
change the working checkouts, not that assessment's frozen application snapshot.

- Withdrawal SMS challenges now bind the customer, normalized amount, recipient
  selection and resolved destination details. Apply migration 015 using the normal
  operator migration workflow before running the updated API. It invalidates
  outstanding phone-only withdrawal codes. OTP issuance now requires transaction
  details; deploy the matching `marketbot-frontend` change with the API.
- Customer market WebSocket origins are checked before upgrading. Malformed and
  non-HTTP origins are rejected. `X-Forwarded-Host` is ignored. Set
  `CUSTOMER_WEB_ORIGIN` to the exact public origin in production; without it the
  fallback compares against `Host`. Missing Origin remains supported for existing
  non-browser clients; customer session authentication still applies.
- Every authenticated backoffice mutation requires a nonempty
  `x-marketbot-intent` header. The matching `marketbot-web` client supplies
  `backoffice-operation` by default, preserving existing route-specific values.
  Money handlers continue to require their specific intent values. Public
  login/logout and safe requests retain their existing behavior. Deploy the
  updated dashboard with the API and update other authenticated API clients.

No production deployment or migration is performed by this change. Resuming the
old Strix run continues assessing its original snapshot. Verify the fixes against
a separately updated lab later; retain the old run for its unfinished coverage.
