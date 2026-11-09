# API module structure

The API is a modular monolith. Each audience has a composition root and its own
HTTP boundary. Financial rules and external clients are shared through explicit
imports and injected dependencies. Audience modules do not import each other.

```text
src/
  app.js                        HTTP server composition, cross-cutting policies
  server.js                     Production bootstrap and shutdown
  config.js                     Environment configuration
  backoffice/
    index.js                    Backoffice module composition
    http/
      authentication.js         Backoffice cookie/session guard
      routes/                   Operator-facing HTTP endpoints
    services/                   Backoffice authentication, reports, operations
  customers/
    index.js                    Customer module composition
    http/
      authentication.js         Customer bearer/session guard
      routes/
        auth.js
        wallet.js
        bank-accounts.js
        market.js
    services/                   Customer use cases and policy
      auth.js                   SMS proof, throttling, session decisions
      wallet.js                 Customer-owned wallet projection
    repositories/               Customer identity and market persistence
    infrastructure/             SMS provider adapters
    domain/                     Customer error contract
  shared/
    register-services.js        Shared service factory and event lifecycle
    services/                   Wallets, users, reservations, financial requests
    infrastructure/             Postgres, Redis, Kafka, market readers, bot client, migrations
      hd-wallet/                Public validation, wallet client and durable allocation
    domain/                     Shared identity validation and errors
    utils/                      Formatting and HTTP-neutral helpers
    http/health.js              Process/dependency health endpoints
  gen/                          Generated exchange protocol code
  migrate.js                    Explicit migration CLI entrypoint
  audit-ledger.js                Ledger audit CLI entrypoint
```

## Patterns and dependency direction

- **Module composition:** Fastify encapsulation keeps `/backoffice/v1` cookie
  authentication out of `/v1` customer routes. Backoffice decorators are scoped
  to that module too.
- **Service layer:** customer authentication controls the SMS/code/session flow;
  customer wallet services derive the user from the authenticated identity.
- **Repository:** customer persistence lives in repositories; neither customer
  services nor HTTP route handlers execute SQL.
- **Dependency injection:** `buildApp` accepts infrastructure and authentication
  dependencies; the authentication service also accepts a repository for tests.
- **Adapters:** SMS, Postgres, Redis, Kafka and the wallet address client remain replaceable
  infrastructure. They do not depend on HTTP route modules.
- **Unit of work:** customer identity repositories use the same transaction helper
  as financial services. Failed OTP guesses commit their attempt count before
  the service returns an error, and successful verification consumes its code
  and creates its session atomically.
- **Event lifecycle:** exchange event persistence and subscription cleanup are
  registered once by shared service composition.

Existing financial services retain their accounting rules and transaction logic.
Wallet seed handling and offline tools belong to the separate `marketbot-wallet`
project. The API never imports it; the projects communicate through the address
service socket protocol. Production migrations run explicitly during deployment.

`test/architecture.test.js` enforces one-way dependencies: shared code cannot
import an audience module, and backoffice/customers cannot import one another.
It also prevents SQL calls from leaking into customer HTTP and service layers.
