# Architecture

## Implemented in Phase 0

`createApp` builds a Fastify instance without binding a port. The server entry point validates configuration, listens and closes Fastify on `SIGINT` or `SIGTERM`. The close hook releases the Kysely connection pool. `/health` checks that HTTP requests can reach the process. `/ready` runs a bounded query through PostgreSQL and checks both extension registration and a PostGIS library function. Migrations run as a separate command so a deployment can track migration failure before routing traffic.

## Planned system

```mermaid
flowchart LR
    Clients[Customer, restaurant, rider and operations apps]
    Evaluator[Evaluator and simulator]
    Payments[Payment provider]
    AI[AI provider]
    subgraph App[Tomato Live modular monolith]
        API[Fastify API and SSE]
        Worker[Dispatch worker]
    end
    DB[(PostgreSQL 17 and PostGIS)]
    Clients -->|HTTP and SSE| API
    Evaluator -->|Documented HTTP routes| API
    Payments -->|Signed webhooks| API
    API -->|Authorized support tool calls| AI
    API <-->|Queries, transactions and event notifications| DB
    Worker <-->|Queue claims and dispatch transactions| DB
```

The API and worker will have separate entry points and share domain modules. Both can run in one deployable. Multiple instances or separate processes must enforce the same invariants through PostgreSQL. Intended modules are identity, orders, payments, rider location, dispatch, tracking and support. Add directories as modules are implemented.

### Proposed data model

| Record                         | Relationship and purpose                                                                                                                    |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Actors, restaurants and riders | Actors hold identities and roles. Restaurants and riders have profiles. Rider profiles store capacity.                                      |
| Orders                         | Each belongs to a customer and a restaurant. Stores order lifecycle, destination and integer total with an explicit currency unit.          |
| Order idempotency records      | Unique by actor and key. Link a canonical request fingerprint and the original outcome to an order.                                         |
| Payments and webhook events    | Payments link to orders and keep separate status and amount. Webhook event IDs are unique.                                                  |
| Rider locations                | One latest-position row per rider, with coordinates and server-received time.                                                               |
| Jobs, offers and assignments   | Jobs link to orders. Offers reserve capacity for a rider and order until expiry or acceptance. Assignments record active and released work. |
| Order events                   | Durable sequence of committed changes for replay and tracking notifications.                                                                |

### Queue and concurrency

Commit a ready order and its durable dispatch job in one transaction. The worker owns matching and uses an indexed query for nearby riders. Use queue row locks and consider `FOR UPDATE SKIP LOCKED` for concurrent claims. Recover interrupted work through database-backed claims with expiring leases and retry rules. Use a stable business lock order across offer creation, acceptance, expiration and capacity release. Lock the relevant order and rider state and use uniqueness constraints to prevent two active assignments for one order. Active assignments plus active reservations must stay within capacity. Evaluate offer expiry with a database timestamp obtained after acquiring the relevant locks. Releasing a reservation and enqueueing a replacement attempt must commit together.

### Location and tracking

Location upserts update a separate rider position row and use UTC receipt time for online eligibility. Reject riders after 60 seconds of silence in the eligibility query. Use a GiST index and `ST_DWithin` on `geography(Point,4326)` for radius filtering, then rank eligible candidates by `ST_Distance` and a stable tie-breaker. Confirm query plans under evaluation traffic before tuning.

SSE connections authorize access to a single order and start with a snapshot. Publish movement, status and ETA changes from committed data. Consider an order event cursor for replay and PostgreSQL notifications as a wake-up signal. A heartbeat and disconnect cleanup bound idle work. Detect cursor gaps and resnapshot when replay is unavailable. Define ETA source and freshness before publishing ETA values.

### Payments and support

Verify the exact timestamp, dot separator and original raw bytes with the configured HMAC-SHA256 secret. Check freshness and compare signatures in constant time. Transactionally deduplicate events, check order and amount, and mark payment successful independent of order status. Restaurant acceptance requires a successful payment inside its transition transaction.

Support requests use real provider tool calls over authorized order facts. Tools scope reads to the requesting actor and return sourced status, ETA and reason codes with freshness when known. Classify delays from operational signals. Provider failures use a deterministic answer from the same authorized facts. Exclude secrets and unrelated customer information from context and responses.

### Trade-offs

One database gives transactional consistency across orders, reservations and dispatch work. Durable event replay adds storage and retention decisions. Use PostgreSQL notifications for prompt delivery and rely on stored events for recovery. Burst traffic and query plans will determine whether location history and ETA computation need separate handling. A single city and the assessment workloads justify measuring PostgreSQL first. See the [architecture decision](docs/decisions/0001-architecture.md).
