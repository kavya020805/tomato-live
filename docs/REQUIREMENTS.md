# Assessment requirements

## Schedule and evaluation

- Competition unlock is 21 December 2026 at 00:00 IST. Submission is due 27 December 2026 at 23:59 IST. The deployment must remain available until 31 January 2027.
- Create a new public GitHub repository after unlock and record genuine work across at least five days. Implementation and the technical walkthrough each account for 50% of the score.
- Design for 50,000 orders per day in one city. The evaluation workload is 100 riders and 300 orders in two minutes. Location updates arrive every five seconds. Riders go offline after 60 seconds of silence. Offers expire after 30 seconds.

## Mandatory acceptance criteria

| ID  | Requirement and evidence expected                                                                                                                                                                                                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1  | JWT authenticates customer, restaurant, rider and admin. Role and ownership checks deny cross-actor access. Strict validation and consistent machine-readable errors are demonstrated.                                                                                                                                          |
| M2  | Only `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` and documented cancellation paths are legal. Concurrent duplicate creates produce one order. Payment, dispatch and order states are independent. Every order JSON includes `id`, `status` and `total`.                                                                 |
| M3  | Frequent rider location pings are ingested efficiently. Indexed spatial lookup selects the nearest eligible rider. Sixty seconds without updates makes a rider offline.                                                                                                                                                         |
| M4  | Readiness enqueues dispatch durably, with no matching in the order HTTP handler. The worker finds nearby eligible riders in a configurable radius. Offers last 30 seconds, expire, and are reassigned. Concurrent workers, connections and processes cannot overbook capacity or double-assign orders. Crashed workers recover. |
| M5  | Authorized SSE starts with a snapshot, then delivers movement, status changes, dynamic ETA and heartbeats. Reconnect and cleanup behavior are demonstrated.                                                                                                                                                                     |
| M6  | Webhooks check HMAC-SHA256 over original bytes, timestamp freshness, timing-safe comparison, order and amount. Payment processing is idempotent and replay-protected. Restaurant acceptance requires a confirmed payment.                                                                                                       |
| M7  | Real AI tool calls answer where-is-my-order and why-is-it-late questions from authorized database facts. Status, ETA and reason reflect available facts. Delays have operational classifications. An outage falls back to grounded facts. Privacy prevents secrets and unrelated customer information from leaking.             |

## Additional scoring targets

| ID          | Acceptance criteria                                                                                                                                                                                                           |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1          | Integration tests exercise dispatch races with real PostgreSQL and separate connections.                                                                                                                                      |
| G2          | Configurable simulator supports 200 orders and 100 moving riders. Also runs 300 orders in 120 seconds with 100 riders and exercises acceptance, pickup, delivery and capacity release.                                        |
| B1          | Compatible two-order route batching.                                                                                                                                                                                          |
| B2          | Surge-aware assignment.                                                                                                                                                                                                       |
| B3          | Endpoint-specific rate limiting.                                                                                                                                                                                              |
| Product     | Premium responsive operations dashboard with a real map, live riders and data-backed metrics. Customer tracking, restaurant and rider workflows, and accessible, polished UI.                                                 |
| Engineering | Docker deployment, persistent data, CI, structured logging, health and readiness, graceful shutdown, reproducible setup, documentation, AI usage log and walkthrough. Keep credentials out of the repository and git history. |

## Phase 9 surge verification

B2 uses [pressure-aware queue selection](SURGE.md) under shared capacity contention while M3 and M4 govern each reservation. The provisional thresholds and acceptable trade-off for older orders remain open for evaluator feedback.

## Phase 5B delivery verification

M2, M4 and G1 extend through [offer acceptance](API_CONTRACT.md#offer-acceptance), active assignment access, pickup, delivery and pre-pickup cancellation. Verify database deadlines after lock waits, active retries, rollback, restart and independent capacity-two releases across pools. The [focused workload](DISPATCH.md#capacity-reuse-on-22-december-2026) must deliver all 300 orders through 200 slots with zero duplicates, lost orders or residual occupancy. The G2 workload delivered [200 of 200 orders](COMPETITION_RESULTS.md#g2) with 100 riders. The competition workload submitted [300 orders in 120 seconds](COMPETITION_RESULTS.md#300-orders-in-120-seconds), had delivered six by then and delivered the last one after 801 seconds. Whether the two minutes cover demand or complete delivery remains an open question.

## Phase 5A dispatch verification

M4 and G1 cover durable processing, nearest eligible discovery, capacity, cancellation, expiry, rotation and authenticated reads across pools. Verify [the 300-order burst](DISPATCH.md) fills 200 slots across 100 riders and retains 100 queued orders. Verify post-lock freshness, rollback, shutdown, restart and a real deadline. Phase 5B builds on these checks.

## Phase 4 location verification

M3 covers [self-service pings](API_CONTRACT.md#rider-location), one current point per rider, offline at 60 seconds and indexed nearest-first discovery. Verify 100 moving riders at five-second intervals, concurrent writers across pools and selective and broad plans against real PostGIS. [Measured workloads](GEOSPATIAL.md) run separately from correctness tests. M4 revalidates capacity and freshness when reserving. M5 will need authenticated order-specific tracking.

## Phase 3 payment verification

M6 is implemented for `payment.succeeded`. Verify [signed input and response semantics](API_CONTRACT.md#signed-payment-webhook), independent event and order uniqueness, rollback with retry, and cancellation before, during and after payment. Across two API pools, 100 identical deliveries must settle once and 100 distinct orders must settle individually. The container test must reject tampered input, block unpaid acceptance and reach READY with one pending dispatch request after authentic settlement. Refund execution remains outside scope.

## Phase 2 order verification

M2 implements creation, authorized retrieval, the order transition policy and cancellation history. Verify one order, one initial event and one set of items across concurrent same-key requests. Verify a durable dispatch request on READY for the producer side of M4. The payment gate for M6 reads the persisted payment status under the order lock. Phase 2 tests use isolated paid database fixtures. Phase 3 adds public confirmation. Phase 5A consumes requests. Phase 5B verifies rider assignments. See the [order API defaults and routes](API_CONTRACT.md#implemented-order-endpoints).

## Evaluator hooks

Phase 1 implements the M1 identity foundation and verifies it against real PostgreSQL. Each future business route still needs its own role, ownership and validation policy before M1 is complete across the assessed API.

### Provisioning actors

`POST /api/eval/actors` must accept unauthenticated provisioning when explicitly enabled by an environment flag.

The route is implemented in Phase 1. The application-specific limits and placement decisions are listed separately from the official shape. [Evaluation fixture assumptions](API_CONTRACT.md#evaluation-fixture-assumptions).

Request example from the brief

```json
{
  "riders": 100,
  "restaurants": 10,
  "customers": 300,
  "near": { "lat": 23.0225, "lng": 72.5714 },
  "rider_capacity": 2
}
```

Response shape with illustrative token placeholders

```json
{
  "riders": [{ "id": "...", "token": "...", "capacity": 2 }],
  "restaurants": [{ "id": "...", "token": "..." }],
  "customers": [{ "id": "...", "token": "..." }]
}
```

### Discovering and accepting offers

`GET /api/riders/:id/offers` returns the shape below. Riders accept via `POST /api/riders/:id/offers/:offerId/accept`.

```json
{ "offers": [{ "offer_id": "...", "order_id": "..." }] }
```

### Delivering payment events

`POST /api/payments/webhook` receives a JSON body and `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>`. Sign the timestamp string, one literal dot and the original request body bytes. Supply the webhook secret at runtime through environment configuration.

```json
{
  "id": "...",
  "type": "payment.succeeded",
  "data": { "order_id": "...", "amount": 100 }
}
```

## Ambiguities

See the [contract decisions and questions](API_CONTRACT.md). Verify evaluator assumptions before implementing fixtures, public schemas or success and error semantics.
