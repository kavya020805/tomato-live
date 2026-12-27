# Architecture

## Phase 7C production topology

```mermaid
flowchart LR
    C[Evaluator and synthetic clients] -->|HTTPS 443| N
    LE[ACME HTTP-01] -->|HTTP 80| N
    subgraph VM[Lightsail Mumbai • Ubuntu 24.04 amd64]
        N[Nginx] -->|127.0.0.1:3000| A[Fastify • SSE • dispatch worker]
        T[Certbot timer] -->|webroot and reload| N
        A -->|SQL and LISTEN| P[(PostgreSQL 17 + PostGIS)]
        M[One-off migration] --> P
        P --> V[(Named volume)]
        P -->|Daily pg_dump| B[Seven local archives]
    end
    A -->|Approved support facts over HTTPS| G[Groq]
```

The [competition instance](https://13.200.89.70/docs) runs a single API process with two embedded dispatch lanes. The API uses a restricted database login. Only the release job uses the database owner for migrations. The tracking listener starts on first subscription. Dispatch reservations, payment evidence and lifecycle history remain independent and persist across API replacements. Recovery depends on the same host and volume. See the [operating procedure](docs/DEPLOYMENT.md#lightsail-operations).

## Implemented in Phase 0

`createApp` builds a Fastify instance without binding a port. The server entry point validates configuration, listens and closes Fastify on `SIGINT` or `SIGTERM`. The close hook releases the Kysely connection pool. `/health` checks that HTTP requests can reach the process. `/ready` runs a bounded query through PostgreSQL and checks both extension registration and a PostGIS library function. Migrations run as a separate command so a deployment can track migration failure before routing traffic.

## Implemented in Phase 1

Migration `0002_identity` adds `actors`, `rider_profiles`, `restaurant_profiles`, `customer_profiles` and `auth_credentials`. UUID primary keys identify actors. Active status and a `timestamptz` creation time live on the actor. The database sessions use UTC. The profile's constant role participates in a composite foreign key to the actor, which prevents attaching a profile to the wrong role. Each profile also has an actor ID primary key. There is one unique index for that composite foreign key target and one for normalized logins. Profile existence is an application creation invariant. The shared insert service creates actors and their profiles in a transaction. Admin needs only an actor row, plus credentials for a seeded login.

Restaurant pickup and optional customer default delivery are `geography(Point, 4326)`. Phase 1 retrieves identity by primary key and credentials by login. Rider identity stores capacity from 1 to 100. Phase 4 keeps current position in a separate write path.

One typed Kysely instance serves readiness, identity reads and writes in each API process. The old probe wrapper owned the pool without exposing the client, which would have forced identity either to open a second pool or bypass the wrapper. The factory now passes the database client from that same wrapper to the modules and keeps the original close hook. The migration runner and seed CLI each own their own short-lived pool because they run as separate processes.

Fastify JWT signs and verifies HS256 with a 32-byte runtime key. Verification requires the expected issuer, audience, UUID subject, role and timestamps. The authentication hook reads the active actor by ID and compares its role to the claim. Route policies then use the database-derived principal to enforce ownership and explicit role grants. Browser tracking uses `fetch` with an Authorization header and consumes a streaming response.

Argon2id hashes use 19 MiB of memory, two passes and parallelism of one. Wrong passwords, unknown logins and inactive actors share one 401 message and execute a verification with the same cost parameters. Login limits each client address to ten attempts per minute per process and caps simultaneous login work at four. Multi-instance deployments use the [shared limits](docs/RATE_LIMITING.md) and an explicit trusted proxy configuration. [OWASP password storage guidance](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html).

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

READY cancellation invalidates the request and releases any reservation atomically. A single query reads the order and its active rider. Lifecycle writers load the assignment in a new statement after the order lock so a concurrent acceptance is visible. Only the assigned rider can pick up and deliver. Terminal resolution revokes rider access.

## Implemented in Phase 3

The [webhook](docs/API_CONTRACT.md#signed-payment-webhook) runs in a separate Fastify plugin scope. Only this route replaces the JSON parser with a bounded Buffer parser. Authentication precedes fatal UTF-8 decoding, JSON parsing and schema validation. The parser checks the amount's original numeric token to prevent fractions that round to integers. Nothing from the sender sets database time.

Migration `0004_payments` records only accepted successes. Each `payment_events` row is both provider evidence and a settlement receipt. Its case-sensitive event primary key and unique order foreign key make a second settlement table unnecessary. The ledger stores event type, amount in the order's fixed INR currency, late-payment flag and database processing time. No raw body, signature or provider timestamp is retained. `orders.payment_status` remains authoritative. Existing paid rows remain protected without fabricating provider evidence on upgrade.

The Read Committed transaction locks the order first, compares stored event facts with the normalized UUID and exact amount, then checks eligibility and total. Same-order contenders observe the committed winner under the lock. Different orders can race for the same ID, so the insert targets only the event primary key with `ON CONFLICT DO NOTHING RETURNING`. An empty result means another order won. Other constraint failures propagate and abort. Evidence, payment status, refund flag and `updated_at` commit together. The provider receives success only after commit.

Cancellation under the same lock either sees the charge and flags refund review, or commits first and causes settlement to set both the refund flag and `after_cancellation`. Neither path reopens a cancelled order. Payment does not advance the lifecycle sequence. Explicit restaurant acceptance remains mandatory, and READY alone creates the pending handoff.

## Implemented in Phase 4

Migration `0005_rider_locations` references the rider profile primary key, which already enforces the actor's role. A new rider has no location. Each accepted ping replaces one WGS 84 geography point and its UTC times. No credential, profile, capacity or order row changes. The shared point constructor maps longitude to X and latitude to Y.

Authentication checks the current active actor before the owner-only write. PostgreSQL takes a single statement timestamp after pool checkout. This avoids transaction-start time on a delayed write. The conditional upsert compares source time, falling back to that receipt on either side. PostgreSQL serializes conflicts on the rider key and checks the winning row after a lock wait. A later observation can win from an earlier-started statement, so `GREATEST` keeps accepted receipts monotonic. Rejections leave the row untouched. See the [ordering window and mixed-client rules](docs/API_CONTRACT.md#rider-location).

The shared online predicate joins active RIDER accounts to receipts newer than statement start minus 60 seconds. It survives restarts without a sweeper. A shift flag can later be an additional eligibility condition, independent of GPS freshness. The internal search accepts the shared database or a transaction, a WGS 84 pickup, a positive radius up to 50,000 metres and a limit from 1 to 100. [ST_DWithin](https://postgis.net/docs/ST_DWithin.html) can use the GiST bounding boxes before exact filtering. [ST_Distance](https://postgis.net/docs/ST_Distance.html) ranks eligible points on the spheroid, then UUID breaks ties. A shortlist from the [geography KNN operator](https://postgis.net/docs/geometry_distance_knn.html) could drop the true winner because it orders on a sphere.

Search takes no row locks and returns configured capacity. Dispatch adds eligibility checks before the limit.

Changing the indexed point creates heap versions and index entries, prevents HOT updates for movement and generates WAL. An index on receipt would also change every ping. [Measured plans](docs/GEOSPATIAL.md) inform that trade-off. Monitor dead tuples, autovacuum lag, WAL volume, index growth, pool waits and tail latency. Long transactions can hold back cleanup. Tune per-table vacuum thresholds if cleanup falls behind. A five-second cadence implies fleet size divided by five writes per second before retries. Rebenchmark sustained movement and realistic search density before increasing capacity or introducing partitioning.

## Implemented in Phase 5A

Migration `0006_dispatch` extends READY requests with scheduling and adds offer history. The [dispatch decision and sequence diagram](docs/DISPATCH.md) explain order-first queue claims, database-enforced slots, time checks and recovery. A pending offer consumes capacity without changing payment or order state. The server owns the optional shared worker. The standalone entry point uses the same module.

## Implemented in Phase 5B

`0007_assignments` keeps the offer as the sole record of slot occupancy. Acceptance sets `accepted_at` and copies that timestamp to the request’s `assigned_at`. This closes matching without advancing order version or changing payment. `invalidated_at` separately records READY cancellation, including after assignment. The due index covers only open requests. Pickup and delivery use the existing transition policy and append one event each. The [lock order and conversion sequence](docs/DISPATCH.md#assignment-conversion) apply across processes.

## Phase 5C reliability review

The [transaction and invariant audit](docs/RELIABILITY.md) covers migrations 0001–0007. During shutdown, the API lets active responses finish, then sweeps connections that became idle during the drain. Each process closes its own database pool. Transaction rollback and the durable request determine what a replacement worker can claim.

## Implemented in Phase 6A

The tracking gateway batches authorized order reads through the ordinary pool. Each read uses one PostgreSQL snapshot for order history, customer ownership, assignment and current location. Transactional triggers issue identifier-only `NOTIFY` wake-ups. The API's dedicated listener reconnects and refreshes active orders. Periodic reconciliation also recovers missed wakes and revalidates access. SSE cursors recover lifecycle history across processes and latest state recovers assignment and GPS. The [tracking design](docs/TRACKING.md) specifies ordering, freshness, bounded output and shutdown.

## Implemented in Phase 6B

Order location snapshots, lifecycle times, settlement evidence and the latest eligible GPS supply the [ETA calculation](docs/ETA.md). Migration `0009_eta` adds bounded movement evidence to the rider's existing row. The same SQL projection and deterministic calculation serve customer GET and SSE. The stream shares one calculation per watched order/customer pair and refreshes through existing reconciliation, location expiry and transactional wakes.

## Implemented in Phase 7A

The support route authenticates an active customer and binds a persisted order to that actor in the tracking query. One statement adds the dispatch handoff, recent offer aggregates, payment time and location receipt. Once the statement completes, the API projects a frozen evidence object and hands only that object to six read-only tools. The renderer uses their outputs and records their calls. The admin route uses the same classifier over a bounded order window. Neither path writes business data or holds a connection during rendering. See [support policy and execution](docs/SUPPORT.md).

## Phase 8A rider guidance

Migration `0010_batching` adds a versioned route for two accepted orders. The worker previews the selected rider’s workload. The API confirms a compatible pair in the acceptance transaction. A rider profile lock serializes changes to accepted work, and a partial index permits one active route per rider. The [batching design](docs/BATCHING.md) covers the lock modes, customer delay limits and route recovery. Customer tracking continues using its existing stage model.

## Phase 8B shared delivery estimates

The authorized read joins the active route by rider and computes just the customer's remaining distance and service counts. GET, SSE and support use the same estimator. Migration `0011_route_tracking` sends order UUID wakes for both members, including old membership on removal. No new runtime grants, pool connections or per-ping writes are required. [Evidence and recovery](docs/TRACKING.md#shared-route-changes)

## Phase 9 geographic pressure

Each enabled worker process shares one bounded [pressure snapshot](docs/SURGE.md) across its lanes. A separate database read aggregates current pickups and unoccupied slots. The claim prioritises due expirations and ranks a bounded queue window before acquiring one order lock. Admin reads use fresh evidence. The existing profile locks, live slot constraints and batch acceptance remain authoritative.

## Phase 10 distributed rate limiting

Migration `0012_rate_limits` adds an unlogged table with one timestamp per policy and keyed subject. A hook after authentication runs one conditional upsert, so all API processes share each allowance. It commits before the handler starts and holds no connection afterwards. Login and provisioning use the client address. Signed payments, probes and workers are exempt. Each API removes expired rows in bounded batches. Limits are admission control only. Order, payment and dispatch constraints remain authoritative. See the [design and measurements](docs/RATE_LIMITING.md).

## Phase 11A competition simulator

The [simulator](docs/SIMULATOR.md) is a separate Node process in `apps/api/scripts/simulator`. It starts two APIs, one worker and PostgreSQL in a disposable Docker network, drives them over loopback HTTP and SSE, and reads the database after its actors stop. The production image excludes the scripts, so no runtime path depends on it. Business state changes only through the public contract. Direct writes are limited to restaurant positions and one admin account, after a check that the database belongs to the run. No route, migration or production setting changed.

## Phase 12A web client

The [web client](docs/FRONTEND.md) in `apps/web` is a static page that plays the checked-in recording. It shares the repository and the recording format with the backend but no code, process or credential. The production image and the dispatch worker do not contain it. A deterministic timeline rebuilds state at any moment, one animation loop drives the page, and MapLibre draws the city below a canvas with the recorded activity. A bundled OpenStreetMap extract replaces the online streets when they fail.

## Phase 12B live client and demonstrations

The page has two more views that use the API on the same origin. Nginx serves the built page, and every API path keeps its own answers.

```mermaid
flowchart LR
    Page[Built page] -->|JSON and fetch streams, bearer header| Nginx
    Nginx --> API[Fastify API]
    API --> DB[(PostgreSQL)]
    Worker[Dispatch worker] --> DB
    API -->|signs a mock event for an eligible demo order| Hook[Normal payment webhook]
    Hook --> DB
```

- **Isolation belongs to the server.** Each demonstration has a row in `demo_sessions`, and its actors carry that ID. Checkout refuses a restaurant from another session, and dispatch offers an order only to a rider with the same session ID or, for ordinary orders, none. Evaluator batches are not a boundary and work as before.
- **The city stays honest.** Pressure and delay reviews leave demonstrations out. A demonstration reads the same calculations for its own session only.
- **No secret leaves the API.** The payment route takes no amount and returns no signature. It loads the caller's own order, signs an event for the stored total and sends it through the ordinary webhook, so all its checks apply.
- **Nothing is reserved forever.** Sessions expire after 30 minutes. The worker then cancels open orders with a recorded reason, releases the rider and deactivates the three accounts. Rows stay as history, and no route resets anything else.
- **Live and recorded state never mix.** The replay engine and the live store are separate and share only presentation.

See the [client](docs/FRONTEND.md#live-demo) and the [contract](docs/API_CONTRACT.md#demonstrations).

## Phase 13C budgets, preview and operator

- **Hosted questions are charged in PostgreSQL first.** One transaction counts and inserts under an advisory lock, and commits before inference. A failed check admits nothing. See [request budgets](docs/SUPPORT.md#request-budgets).
- **The operations preview is a file.** It is generated from the real rules, bundled with the page and separate from every live view.
- **The administrator has no route.** A command inside the API container accepts a password hash on standard input. See [the runbook](docs/DEPLOYMENT.md#private-administrator).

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
    API -->|Tool definitions and compact results| AI
    API <-->|Queries, transactions and event notifications| DB
    Worker <-->|Queue claims and dispatch transactions| DB
```

The API and worker have separate entry points and share domain modules. Both can run in one deployable. Multiple instances or separate processes must enforce the same invariants through PostgreSQL. Intended modules are identity, orders, payments, rider location, dispatch, tracking and support. Add directories as modules are implemented.

### Proposed data model

| Record                       | Relationship and purpose                                                                                                   |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Payments and webhook events  | Implemented. Orders own payment status. One accepted provider event per order records the amount.                          |
| Rider locations              | One latest-position row per rider, with coordinates and server-received time.                                              |
| Jobs, offers and assignments | Jobs link to orders. Each occupied offer reserves one slot through acceptance and pickup. Terminal offers retain evidence. |

### Support

Phase 7B completes M7 with [Groq local function calling](docs/SUPPORT.md#hosted-inference). Both rounds share one process-local admission slot and one deadline. The provider receives compact facts after tool validation. A fresh authorized SQL statement supplies all values for the response, including fallback after an attempted call. The worker, operations view and readiness checks have no dependency on inference.

```mermaid
flowchart TD
    Q[Active customer and owned order] --> S[Read evidence and release pool slot]
    S -->|Local only or busy| D[Deterministic intent]
    S -->|Sanitized question and definitions| G[Groq selects functions]
    G --> T[Validate calls and run bound tools]
    T -->|Compact results with call IDs| P[Groq selects intent and claims]
    P --> V[Validate claims against executed tools]
    V --> R[Recheck authorization and refresh evidence]
    G -->|Failure| R
    T -->|Invalid| R
    P -->|Failure| R
    R -->|No valid plan| D
    R -->|Valid plan| A[Render current facts]
    R -->|Access lost or read failed| E[HTTP error]
    D --> A
```

### Trade-offs

One database gives transactional consistency across orders, reservations and dispatch work. Durable event replay adds storage and retention decisions. Use PostgreSQL notifications for prompt delivery and rely on stored events for recovery. Burst traffic and query plans will determine whether location history and ETA computation need separate handling. A single city and the assessment workloads justify measuring PostgreSQL first. See the [architecture decision](docs/decisions/0001-architecture.md).
