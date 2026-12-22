# Phase 5A decision · PostgreSQL dispatch

Use the existing READY handoff as a due-time queue. The HTTP transaction records intent and returns. Network calls, spatial ranking and rider contention stay out of checkout and status changes. PostgreSQL already owns the order, history and capacity, so a single commit can acknowledge work and reserve a slot. There is no external acknowledgement gap or lease to recover.

## Lock order

| Operation         | First                                      | Second                       | Then                                                                    |
| ----------------- | ------------------------------------------ | ---------------------------- | ----------------------------------------------------------------------- |
| Match             | One eligible order, FOR UPDATE SKIP LOCKED | Re-read and lock due request | One rider profile, shared account and location locks, then insert offer |
| Expire            | Same order claim                           | Same request check           | Resolve pending offer and requeue, commit before matching again         |
| Cancel READY      | Order FOR UPDATE                           | Invalidate request           | Resolve pending offer                                                   |
| Future acceptance | Order FOR UPDATE                           | Request                      | Profile, account, location, offer                                       |

Queue selection locks only the order. The request may have changed since the scan, so check it again in a fresh READ COMMITTED statement. Never hold a request while waiting for its order. An expiry or cancellation only removes occupancy under the order lock. It cannot overbook and needs no second rider lock. A worker that saw an old slot as occupied can safely retry.

## One row per offer

A live offer is the reservation. Unique live keys on order and on (rider, slot), plus an integer slot bounded by a composite reference to the current profile capacity, enforce both limits even for conflicting inserts. Release clears the capacity reference while retaining the historical slot number. A capacity reduction below a live slot fails. Phase 5B can keep both keys occupied while changing state to accepted. It must recheck authenticated ownership, payment, READY, activity, freshness and a strict database deadline after locks. No acceptance path exists yet.

Rank fresh, active riders around the order pickup snapshot using indexed geography, exact distance and UUID. Apply occupancy and rotation before limiting. Lock only the selected profile, then stabilize the account and location and use a fresh snapshot for the final capacity, position and time checks. A lost race schedules a short retry. No external I/O occurs inside the transaction.

## Queue lifecycle

The partial due index orders valid requests by `next_attempt_at`, original READY time and UUID. Newly committed work is immediately eligible. A successful match sets the next wake-up to the offer's exact database deadline. A lost profile race retries in 100 ms. Empty searches back off for 0.5, 1, 2, 4 and then 8 seconds. Once due, an older retry sorts ahead of new arrivals. The backoff caps the scheduled delay. A backlog can still extend waiting time.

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

The integration suite exercises upgrades, lock waits, rollback, cancellation, capacity and two independent pools. The production-image smoke uses a real 30-second deadline across an API stop, starts the standalone worker during a database outage and verifies rotation and rider reads after recovery. No acceptance, delivery, route batching or full simulator is included.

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
