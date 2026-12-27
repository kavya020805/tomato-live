# Phase 5A decision · PostgreSQL dispatch

Use the existing READY handoff as a due-time queue. The HTTP transaction records intent and returns. Network calls, spatial ranking and rider contention stay out of checkout and status changes. PostgreSQL already owns the order, history and capacity, so a single commit can acknowledge work and reserve a slot. There is no external acknowledgement gap or lease to recover.

Phase 9 optionally [ranks due orders by pressure](SURGE.md#policy-and-fairness). With a fresh snapshot, the worker claims due expirations first and considers up to 128 due orders for bounded priority. The same post-lock checks apply. The original due-time ordering is the default and fallback.

## Lock order

| Operation          | First                                      | Second                        | Then                                                                    |
| ------------------ | ------------------------------------------ | ----------------------------- | ----------------------------------------------------------------------- |
| Match              | One eligible order, FOR UPDATE SKIP LOCKED | Re-read and lock due request  | One rider profile, shared account and location locks, then insert offer |
| Expire             | Same order claim                           | Same request check            | Resolve pending offer and requeue, commit before matching again         |
| Cancel READY       | Order FOR NO KEY UPDATE                    | Profile if assigned           | Invalidate request, resolve offer and retire any route                  |
| Accept offer       | Order FOR NO KEY UPDATE                    | Request                       | Profile, account, location, offer, optional route                       |
| Pickup or delivery | Order FOR NO KEY UPDATE                    | Profile for active assignment | Event, order update, release on delivery and route reconciliation       |
| Payment            | Order FOR UPDATE                           | Event identity and receipt    | Payment status and any refund flag                                      |

Queue selection locks only the order. The request may have changed since the scan, so check it again in a fresh READ COMMITTED statement. Never hold a request while waiting for its order. Pending expiry and cancellation release occupancy under the order lock. Accepted work also serializes on the profile for [route reconciliation](BATCHING.md#persistence-and-concurrency). A worker that saw an old slot as occupied can safely retry.

## One row per offer

A live offer is the reservation. Unique live keys on order and on (rider, slot), plus an integer slot bounded by a composite reference to the current profile capacity, enforce both limits even for conflicting inserts. Release clears the capacity reference while retaining the historical slot number. A capacity reduction below a live slot fails. Migration `0007_assignments` retains the unique keys, history indexes and foreign keys. Only PENDING and ACCEPTED have non-null `slot_limit` and no resolution. ACCEPTED and COMPLETED require an acceptance timestamp in the half-open offer window. EXPIRED and PENDING forbid it. CANCELLED preserves whether acceptance happened. Resolution must be finite and at least as late as creation and any acceptance. Expiry must also reach its deadline.

```mermaid
stateDiagram-v2
  [*] --> PENDING: occupy one slot
  PENDING --> ACCEPTED: same slot
  PENDING --> EXPIRED: release
  PENDING --> CANCELLED: release
  ACCEPTED --> ACCEPTED: pickup retains slot
  ACCEPTED --> COMPLETED: delivery releases
  ACCEPTED --> CANCELLED: READY cancellation releases
```

## Assignment conversion

A retry of an acceptance that is already committed and active returns from the first read of its transaction, before any lock. The read is one snapshot of the offer, order, request, profile and account, so it reports a state that really existed. Everything else takes the locks below.

```mermaid
sequenceDiagram
  actor R as Rider
  participant API
  participant DB as PostgreSQL
  R->>API: POST /api/riders/:id/offers/:offerId/accept
  API->>DB: Look up order ID by offer and authenticated rider
  API->>DB: Begin READ COMMITTED, lock order then request
  API->>DB: Lock profile, actor, location and intended offer
  alt Same active assignment
    API->>DB: Commit read-only result
    API-->>R: 200 ACCEPTED
  else Eligible pending offer
    API->>DB: Sample clock once and conditionally update pending row
    alt Fresh and before deadline
      API->>DB: Copy accepted_at to request assigned_at and commit
      API-->>R: 200 ACCEPTED, order still READY
    else Offline or expired
      API-->>R: 409 without mutation
    end
  else Resolved or ineligible
    API-->>R: 409 without mutation
  end
```

The initial lookup only discovers the order lock key. Recheck payment, lifecycle, READY sequence, request validity, profile capacity, activity and actual offer ownership under locks. READ COMMITTED gives each subsequent statement a fresh snapshot. A materialized one-row query samples `clock_timestamp()` in the conversion write after the final offer lock. That same instant must be earlier than expiry and less than 60 seconds after receipt. A transaction or statement start time taken before blocking could incorrectly pass. The committed timestamp preserves PostgreSQL precision. No network calls to external services occur in the transaction.

The queue closes via `assigned_at`. Both the scan and locked recheck exclude it, and cleanup only resolves pending rows. No order event or version increment occurs at acceptance. Movement outside the original radius is allowed. Active retries return the existing result without another eligibility window. Neither missed GPS pings nor worker restarts revoke the assignment. For prolonged silence, a future operations workflow should contact the rider and verify custody before any audited recovery under the order lock. There is no automatic reassignment after acceptance.

A new status transaction reads the active assignment after locking the order. Pickup leaves occupancy unchanged. Delivery clears the slot on that order and rider only, records completion and commits the DELIVERED event together. Admin READY cancellation invalidates the request and resolves any occupant while retaining payment, acceptance and refund review. Acceptance then cancellation may both succeed. Cancellation first excludes delayed acceptance or pickup. Pickup first prevents cancellation.

Rank fresh, active riders around the order pickup snapshot using indexed geography, exact distance and UUID. Apply occupancy and rotation before limiting. Lock only the selected profile, then stabilize the account and location and use a fresh snapshot for the final capacity, position and time checks. A lost race schedules a short retry. No external I/O occurs inside the transaction.

## Queue lifecycle

The partial due index orders valid requests by `next_attempt_at`, original READY time and UUID. Newly committed work is immediately eligible. A successful match sets the next wake-up to the offer's exact database deadline. A lost profile race retries in 100 ms. Empty searches retry after 0.5 seconds, then 1 second, then a random 1.5–2 seconds per miss. This reduces the former eight-second ceiling and spreads probes. Releases never scan or wake the backlog. Sustained shortages cost more searches. Once due, an older retry sorts ahead of new arrivals. The backoff caps the scheduled delay. A backlog can still extend waiting time.

Each lane processes one job at a time. Idle polling defaults to 250 ms. Database failures are logged with sanitized codes and retried with a delay capped at five seconds. A disconnect before commit releases the locks and rolls back the offer and schedule together. After commit a restart sees the deadline, even if the process missed the commit response. An early wake-up repairs the schedule. A persistent per-job SQL error needs operator attention.

```mermaid
sequenceDiagram
  participant Restaurant
  participant API
  participant DB as PostgreSQL
  participant W as Worker
  participant R as Rider
  Restaurant->>API: Set order READY
  API->>DB: Commit READY, event and request
  API-->>Restaurant: Return READY
  W->>DB: Lock one due order, skip locked rows
  W->>DB: Recheck request, rank riders, lock one profile
  W->>DB: Recheck eligibility and commit offer plus deadline
  R->>API: GET /api/riders/:id/offers
  API->>DB: Read own valid offers before deadline
  API-->>R: Offer and order IDs
  alt Admin cancels
    API->>DB: Lock order, invalidate request and release slot atomically
  else Deadline reached
    W->>DB: Lock order and request, expire offer and commit release
    W->>DB: Claim due request again for another rider
  end
```

## Rotation and expiration

Use the provisional 3 km radius without expansion. A fresh location is strictly younger than 60 seconds. Untried eligible riders rank first by spheroidal distance and then UUID. Each tried rider sits out for 30 seconds after their deadline. Among returning candidates the least recently offered goes first. A new arrival can therefore win while a previous rider cools down. The next search always considers everyone in range, even when the nearest 100 are full.

A pending rider who goes offline keeps the reservation to its deadline. After 30 seconds the read API hides the offer even if all workers are down. Cleanup can lag, temporarily reducing available capacity. A worker records EXPIRED and clears the slot reference once. The request stays due for the next transaction. If admin cancellation wins, the terminal order and invalidated request prevent further claims. Payment evidence and the refund review flag are independent.

## Verification

The integration suite exercises upgrades, lock waits, rollback, cancellation, capacity and two independent pools. The production-image smoke uses a real 30-second deadline across an API stop, starts the standalone worker during a database outage and verifies rotation and rider reads after recovery. The same smoke now checks acceptance through restart past a real deadline, API-only checkout through delivery and independent capacity-two reuse. Phase 8A adds [optional route batching](BATCHING.md). The full simulator remains future work.

## Concurrent burst on 22 December 2026

Run `docker build -t tomato-live-api:smoke .` followed by `pnpm dispatch:bench`. Docker Desktop on Windows, Linux amd64, Node 24.24.0, PostgreSQL 17.12 and PostGIS 3.7.0. Two production API containers each ran two worker lanes against a fresh Testcontainer. Ten pickup locations within 810 m of the center and 100 capacity-two riders within 1 km made every rider reachable. Locations were refreshed immediately before the burst. The measurement loop stops within 20 seconds, inside both the freshness and offer windows.

One transaction seeded 300 paid orders and their READY events and requests. Time runs from the stored READY timestamp to database offer creation, including initial polling. This excludes prior checkout, HTTP and acceptance. The 100 unoffered requests remain in the backlog and have no first-offer percentile.

| Observation                                              | Final image                                 |
| -------------------------------------------------------- | ------------------------------------------- |
| First-offer p50 / p95 / p99 for 200 orders               | 1,174.64 / 2,088.19 / 2,156.29 ms           |
| Time to fill 200 slots and throughput                    | 2,171.50 ms, 92.10 offers/s                 |
| Created / occupied / distinct offered orders             | 200 / 200 / 200                             |
| Queued without offers / total requests                   | 100 / 300                                   |
| Overbooked riders / duplicate offers / unexpected errors | 0 / 0 / 0                                   |
| Offers per process / retries after contention            | 94 and 106 / 71 and 62                      |
| Peak sampled DB sessions / concurrent lock waiters       | 4 / 3 across 80 samples, excluding observer |
| Docker memory sample after filling, API A / API B / DB   | 77.20 / 78.88 / 78.38 MiB                   |

An in-run EXPLAIN ANALYZE took 3.519 ms, scanned 100 points through the GiST index and made 100 live-slot bitmap index probes. Top-N sorting used 25 kB. Lock samples can miss short waits. The memory readings are snapshots. This is a local burst with no capacity release or moving-rider workload. The separate integration cases include 100 jobs competing for two slots and a rider beyond 100 full nearer profiles.

## Capacity reuse on 22 December 2026

Build `docker build -t tomato-live-api:smoke .` and run `pnpm reuse:bench` separately from CI. A new disposable PostGIS database and two production containers (two worker lanes each) use loopback HTTP. The original Phase 5B runs used `.tools/phase5b-<uuid>/summary.json`. The [Phase 5C rerun](RELIABILITY.md) writes a new timestamped directory. Only aggregate measurements are written. This Windows Docker Desktop run used Node 24.24.0, PostgreSQL 17 and PostGIS 3.7 on Linux amd64.

The timer starts after startup and migration and covers evaluator provisioning, 300 individual checkouts, signed payments, restaurant transitions, moving locations, polling, acceptance, pickup and delivery. Ten restaurants and all riders share a reachable area. The 100 riders move around a circle with pings every five seconds. The harness uses up to 12 concurrent calls per batch. It picks up immediately after acceptance, holds all 200 slots until the remaining 100 requests have recorded misses, waits two seconds and then simulates up to 20 deliveries per wave at least one second apart. This deliberately compressed cadence measures slot reuse. Travel time and the full two-minute G2 simulator remain outside this test.

| Final production image result                                      |                    Observed |
| ------------------------------------------------------------------ | --------------------------: |
| Created / offered / accepted / delivered / completed rows          | 300 / 300 / 300 / 300 / 300 |
| Offers by worker process / location pings                          |           151 and 149 / 500 |
| Peak occupancy / initially waiting / reuses                        |             200 / 100 / 100 |
| Expired / orphaned / still occupied / backlog / lost               |           0 / 0 / 0 / 0 / 0 |
| Duplicate assignments / capacity violations / duplicate deliveries |                   0 / 0 / 0 |
| Missing evidence / unexpected errors                               |                       0 / 0 |
| Timed workload                                                     |                    23.020 s |

| Milliseconds                           |     p50 |      p95 |      p99 |
| -------------------------------------- | ------: | -------: | -------: |
| READY to first offer, all 300          |  990.97 |  9216.17 | 10133.15 |
| First offers on first-use slots (200)  |  746.97 |  1179.99 |  1192.72 |
| First offers on reused slots (100)     | 6630.66 | 10085.95 | 10281.33 |
| HTTP acceptance                        |   34.16 |    60.18 |    66.98 |
| HTTP delivery through release response |   25.48 |    37.87 |    41.35 |
| Slot resolution to next reservation    |  569.21 |  1391.32 |  1737.29 |

Phase 5C corrected the labels above and preserved the Phase 5B values. The old `blocked` counted missed requests at full occupancy. `initiallyFeasible` subtracted that count from all orders. Neither identified the orders in the latency groups. The new `missedAtFullOccupancy` reports that snapshot separately. `firstOfferMs` measures attempt one from READY, split by physical slot history into `firstUseSlotFirstOfferMs` and `reusedSlotFirstOfferMs` (formerly `initialOfferMs` and `blockedOfferMs`). `reuseGapMs` uses every previous resolution to subsequent reservation on that slot. Each distribution includes its own sample count. Poll timing, contention and retry scheduling also affect these latencies.

Nearest-rank percentiles use database timestamps for first offers and reuse gaps, and client elapsed time for HTTP. Reuse gaps include commit, demand, polling and contention. The two-second cap limits scheduled backoff only. This is a local observation with no controlled eight-second comparison. Database checks start from every order and inspect settlement, delivery events, request closure, offer state, counts per order and consecutive occupied intervals per rider and slot. The runner fails if any order remains incomplete. A first run delivered 300 orders but failed during Docker log collection. After increasing the log buffer, two independent runs passed in 24.038 and 23.020 seconds.
