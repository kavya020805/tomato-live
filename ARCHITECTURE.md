# Architecture

## Implemented in Phase 0

`createApp` builds a Fastify instance without binding a port. The server entry point validates configuration, listens and closes Fastify on `SIGINT` or `SIGTERM`. The close hook releases the Kysely connection pool. `/health` checks that HTTP requests can reach the process. `/ready` runs a bounded query through PostgreSQL and checks both extension registration and a PostGIS library function. Migrations run as a separate command so a deployment can track migration failure before routing traffic.

## Implemented in Phase 1

Migration `0002_identity` adds `actors`, `rider_profiles`, `restaurant_profiles`, `customer_profiles` and `auth_credentials`. UUID primary keys identify actors. Active status and a `timestamptz` creation time live on the actor. The database sessions use UTC. The profile's constant role participates in a composite foreign key to the actor, which prevents attaching a profile to the wrong role. Each profile also has an actor ID primary key. There is one unique index for that composite foreign key target and one for normalized logins. Profile existence is an application creation invariant. The shared insert service creates actors and their profiles in a transaction. Admin needs only an actor row, plus credentials for a seeded login.

Restaurant pickup and optional customer default delivery are `geography(Point, 4326)`. Phase 1 retrieves identity by primary key and credentials by login. Rider identity stores capacity from 1 to 100. Phase 4 keeps current position in a separate write path.

One typed Kysely instance serves readiness, identity reads and writes in each API process. The old probe wrapper owned the pool without exposing the client, which would have forced identity either to open a second pool or bypass the wrapper. The factory now passes the database client from that same wrapper to the modules and keeps the original close hook. The migration runner and seed CLI each own their own short-lived pool because they run as separate processes.

Fastify JWT signs and verifies HS256 with a 32-byte runtime key. Verification requires the expected issuer, audience, UUID subject, role and timestamps. The authentication hook reads the active actor by ID and compares its role to the claim. Route policies then use the database-derived principal to enforce ownership and explicit role grants. Authenticated browser tracking can later use `fetch` with an Authorization header and consume a streaming response. The bearer token stays in the header.

Argon2id hashes use 19 MiB of memory, two passes and parallelism of one. Wrong passwords, unknown logins and inactive actors share one 401 message and execute a verification with the same cost parameters. Login limits each socket IP to ten attempts per minute per process and caps simultaneous login work at four. Multi-instance deployments would need shared abuse controls and an explicit trusted proxy configuration. [OWASP password storage guidance](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html).

Evaluator provisioning assigns UUIDs before insertion and does one bulk write per nonempty table in one transaction. Token signing runs before commit, and the HTTP success response is sent after commit. A failed write or signature rolls back the actors and profiles. Each call stamps a new batch UUID for provenance. Roles and ownership determine access across batches. See the [evaluation contract and assumptions](docs/API_CONTRACT.md#evaluation-fixture-assumptions).

## Implemented in Phase 2

```mermaid
stateDiagram-v2
    [*] --> PLACED
    PLACED --> ACCEPTED: owning restaurant, paid
    ACCEPTED --> READY: owning restaurant, paid
    READY --> PICKED_UP: verified rider assignment
    PICKED_UP --> DELIVERED: verified rider assignment
    PLACED --> CANCELLED: customer, restaurant or admin
    ACCEPTED --> CANCELLED: restaurant or admin
    READY --> CANCELLED: admin
    DELIVERED --> [*]
    CANCELLED --> [*]
```

Migration `0003_orders` adds orders, line items, creation keys, append-only application history and dispatch requests. Customer and restaurant foreign keys reference role-specific profiles. The order snapshots carry PostGIS WGS 84 pickup and delivery points. Monetary totals and line prices use bounded integer INR paise. Creation facts and items are immutable through the order API. The composite item and event keys serve ordered per-order reads. A partial dispatch index orders pending work by creation time.

Creation reserves `(customer_id, idempotency_key)` with a targeted `INSERT … ON CONFLICT DO NOTHING`. The deferred order foreign key permits the reservation before the order exists and rejects an incomplete commit. A competing transaction waits for the unique key winner. After a conflict, a separate Read Committed statement can see the committed key even if the insert's original snapshot could not. The transaction commits the order, items, key and initial event together. A rollback releases the key for another attempt. Replay uses the stored normalized-request digest and reconstructs the original response from immutable facts and initial defaults. Preserve those defaults for existing records when evolving the contract. [PostgreSQL transaction isolation](https://www.postgresql.org/docs/17/transaction-iso.html).

Status writes lock the order first and evaluate one transition policy against the row returned under lock. That row supplies ownership, lifecycle and payment state. The update and next numbered event commit together. For READY, the same transaction adds one dispatch request referencing that READY event. Paid cancellation records actor, previous state, time and reason in history, keeps payment evidence and marks refund review outstanding.

The future worker can discover committed pending requests after downtime. It must lock the order before related rows, then recheck both READY status and handoff eligibility under lock before assigning. Cancellation invalidates a READY handoff in the same transaction and will release reservations or assignments there once those tables exist. Rider routes fail closed until a trusted assignment lookup can supply evidence.

## Implemented in Phase 3

The [webhook](docs/API_CONTRACT.md#signed-payment-webhook) runs in a separate Fastify plugin scope. Only this route replaces the JSON parser with a bounded Buffer parser. Authentication precedes fatal UTF-8 decoding, JSON parsing and schema validation. The parser checks the amount's original numeric token to prevent fractions that round to integers. Nothing from the sender sets database time.

Migration `0004_payments` records only accepted successes. Each `payment_events` row is both provider evidence and a settlement receipt. Its case-sensitive event primary key and unique order foreign key make a second settlement table unnecessary. The ledger stores event type, amount in the order's fixed INR currency, late-payment flag and database processing time. No raw body, signature or provider timestamp is retained. `orders.payment_status` remains authoritative. Existing paid rows remain protected without fabricating provider evidence on upgrade.

The Read Committed transaction locks the order first, compares stored event facts with the normalized UUID and exact amount, then checks eligibility and total. Same-order contenders observe the committed winner under the lock. Different orders can race for the same ID, so the insert targets only the event primary key with `ON CONFLICT DO NOTHING RETURNING`. An empty result means another order won. Other constraint failures propagate and abort. Evidence, payment status, refund flag and `updated_at` commit together. The provider receives success only after commit.

Cancellation under the same lock either sees the charge and flags refund review, or commits first and causes settlement to set both the refund flag and `after_cancellation`. Neither path reopens a cancelled order. Payment does not advance the lifecycle sequence. Explicit restaurant acceptance remains mandatory, and READY alone creates the pending handoff.

## Implemented in Phase 4

Migration `0005_rider_locations` references the rider profile primary key, which already enforces the actor's role. A new rider has no location. Each accepted ping replaces one WGS 84 geography point and its UTC times. No credential, profile, capacity or order row changes. The shared point constructor maps longitude to X and latitude to Y.

Authentication checks the current active actor before the owner-only write. PostgreSQL takes a single statement timestamp after pool checkout. This avoids transaction-start time on a delayed write. The conditional upsert compares source time, falling back to that receipt on either side. PostgreSQL serializes conflicts on the rider key and checks the winning row after a lock wait. A later observation can win from an earlier-started statement, so `GREATEST` keeps accepted receipts monotonic. Rejections leave the row untouched. See the [ordering window and mixed-client rules](docs/API_CONTRACT.md#rider-location).

The shared online predicate joins active RIDER accounts to receipts newer than statement start minus 60 seconds. It survives restarts without a sweeper. A shift flag can later be an additional eligibility condition, independent of GPS freshness. The internal search accepts the shared database or a transaction, a WGS 84 pickup, a positive radius up to 50,000 metres and a limit from 1 to 100. [ST_DWithin](https://postgis.net/docs/ST_DWithin.html) can use the GiST bounding boxes before exact filtering. [ST_Distance](https://postgis.net/docs/ST_Distance.html) ranks eligible points on the spheroid, then UUID breaks ties. A shortlist from the [geography KNN operator](https://postgis.net/docs/geometry_distance_knn.html) could drop the true winner because it orders on a sphere.

Search takes no row locks and returns configured capacity. Future dispatch must lock reservation state and recheck active status, freshness, outstanding offers and assignments before committing capacity. Keep route computation outside those locks. No worker or tracking stream consumes the results yet.

Changing the indexed point creates heap versions and index entries, prevents HOT updates for movement and generates WAL. An index on receipt would also change every ping. [Measured plans](docs/GEOSPATIAL.md) inform that trade-off. Monitor dead tuples, autovacuum lag, WAL volume, index growth, pool waits and tail latency. Long transactions can hold back cleanup. Tune per-table vacuum thresholds if cleanup falls behind. A five-second cadence implies fleet size divided by five writes per second before retries. Rebenchmark sustained movement and realistic search density before increasing capacity or introducing partitioning.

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

| Record                       | Relationship and purpose                                                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Payments and webhook events  | Implemented. Orders own payment status. One accepted provider event per order records the amount.                                           |
| Rider locations              | One latest-position row per rider, with coordinates and server-received time.                                                               |
| Jobs, offers and assignments | Jobs link to orders. Offers reserve capacity for a rider and order until expiry or acceptance. Assignments record active and released work. |

### Queue and concurrency

The future worker owns matching and uses an indexed query for nearby riders. Consider `FOR UPDATE SKIP LOCKED` for concurrent claims while preserving the order-first lock convention. Recover interrupted work through database-backed claims with expiring leases and retry rules. Use a stable business lock order across offer creation, acceptance, expiration and capacity release. Lock the relevant order and rider state and use uniqueness constraints to prevent two active assignments for one order. Active assignments plus active reservations must stay within capacity. Evaluate offer expiry with a database timestamp obtained after acquiring the relevant locks. Releasing a reservation and enqueueing a replacement attempt must commit together.

### Tracking

SSE connections authorize access to a single order and start with a snapshot. Publish movement, status and ETA changes from committed data. Consider an order event cursor for replay and PostgreSQL notifications as a wake-up signal. A heartbeat and disconnect cleanup bound idle work. Detect cursor gaps and resnapshot when replay is unavailable. Define ETA source and freshness before publishing ETA values.

### Support

Support requests use real provider tool calls over authorized order facts. Tools scope reads to the requesting actor and return sourced status, ETA and reason codes with freshness when known. Classify delays from operational signals. Provider failures use a deterministic answer from the same authorized facts. Exclude secrets and unrelated customer information from context and responses.

### Trade-offs

One database gives transactional consistency across orders, reservations and dispatch work. Durable event replay adds storage and retention decisions. Use PostgreSQL notifications for prompt delivery and rely on stored events for recovery. Burst traffic and query plans will determine whether location history and ETA computation need separate handling. A single city and the assessment workloads justify measuring PostgreSQL first. See the [architecture decision](docs/decisions/0001-architecture.md).
