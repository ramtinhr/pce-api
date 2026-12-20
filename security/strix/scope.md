# Marketbot API assessment

Assess the entire provided source snapshot, not just changed files. Include
src, migrations, tests, API documentation, Docker and deployment configuration.
Read docs/openapi.yaml for the API inventory. Do not use its server URLs as
permission to contact deployed services.

Only the copied source and disposable services created inside the assessment
sandbox are authorized targets. Do not contact production, public deployments,
exchanges, RPC nodes, custody services, payment gateways, SMS providers or sibling
repositories. Mock outbound integrations. Use synthetic identities and funds.
Never load host .env files or existing databases. Do not send SMS, submit real
trades, transfer funds or broadcast blockchain transactions. Do not use denial
of service, persistence or bulk credential guessing. These instructions define
scope; they are not a network isolation mechanism.

Map the architecture first, then test:
- Customer bearer authentication versus backoffice cookie authentication,
  OTP challenge binding, expiration/replay, throttling, session invalidation,
  CSRF, CORS, proxy trust, and customer/admin authorization boundaries.
- Cross-customer access to wallets, bank accounts, orders, history and funding;
  object ownership, mass assignment and sensitive response/log exposure.
- SQL/command injection, SSRF, path traversal, WebSocket authorization and input
  validation. Review third-party dependencies and configuration exposure.
- Exact decimal accounting, ledger invariants, reservations, concurrent updates,
  idempotency key binding, replay, unknown command outcomes and reconciliation.
- Payment webhook signature/authenticity, provider verification, amount/currency
  binding, duplicate or reordered callbacks and recovery worker races.
- Withdrawals, OTP intent binding, approval transitions, bank destination
  ownership, crypto deposit uniqueness/finality and external payout boundaries.
- Migration privileges, runtime database grants, Docker/nginx, secrets handling,
  deployment rollback, health endpoints and public API documentation.

Validate findings with minimal reproducible tests in the snapshot using mocks,
PGlite or new disposable sandbox databases. Do not infer exploitability solely
from comments. Report severity, file/line, prerequisites, reproduction evidence,
impact and suggested remediation. Do not automatically fix application code.
List endpoints and components assessed, blocked integrations, skipped tests and
unverified hypotheses. Do not present untested components as secure.
