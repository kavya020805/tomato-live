# Dynamic delivery ETA

The estimate uses persisted pickup and delivery coordinates, the current order and payment state, real lifecycle and assignment timestamps, and the latest eligible GPS row. PostGIS evaluates WGS 84 spheroidal distances in metres. This handles short legs, negative coordinates and longitude wraparound without using degrees as a distance. The model uses geographic approximations and provisional timing assumptions. It has no road routing, traffic feed, kitchen predictions or historical fleet training. [PostGIS geography distance](https://postgis.net/docs/ST_Distance.html).

## Stages and formulas

Travel time in seconds is geographic metres × 1.35 ÷ speed in metres per second. The detour factor accounts provisionally for extra distance from streets and turns. The baseline speed is 5 m/s (18 km/h, using 1 m/s = 3.6 km/h). Active-rider speed is applied to the current rider leg. The future restaurant-to-customer leg uses the baseline. The customer trip includes a 30 s delivery handoff.

| Stage               | Evidence and remaining time                                                                                                                                                                                                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AWAITING_PAYMENT    | Unavailable with PAYMENT_REQUIRED. Covers pending or failed payment.                                                                                                                                                                                                                 |
| AWAITING_ACCEPTANCE | 90 s minus time since the success receipt, plus 480 s prep, 120 s dispatch, 90 s pickup travel, 45 s collection and the customer trip. At 90 s it becomes unavailable with ACCEPTANCE_DELAY. Old paid orders without a receipt have MISSING_EVIDENCE.                                |
| PREPARING           | 480 s minus time since the ACCEPTED event, plus 120 s dispatch, 90 s pickup travel, 45 s collection and the customer trip. At 480 s it becomes unavailable with PREPARATION_DELAY.                                                                                                   |
| AWAITING_RIDER      | The greater of 60 s and 120 s minus time since READY, plus provisional 90 s pickup travel, 45 s collection and the customer trip. DISPATCH_WAIT indicates uncertain assignment. At 180 s it becomes unavailable with DISPATCH_DELAY. Pending offers contribute no location evidence. |
| TO_RESTAURANT       | Fresh rider-to-pickup travel, 45 s collection and the customer trip.                                                                                                                                                                                                                 |
| TO_CUSTOMER         | Fresh rider-to-customer travel and 30 s delivery handoff.                                                                                                                                                                                                                            |
| DELIVERED           | Zero remaining and actual persisted delivery time.                                                                                                                                                                                                                                   |
| CANCELLED           | Unavailable with ORDER_CANCELLED.                                                                                                                                                                                                                                                    |

The defaults are typed in [the ETA configuration](../apps/api/src/eta/config.ts). Durations must be positive integer seconds up to one hour and dispatch thresholds must be ordered. Default speed must be 2.5–10 m/s and the detour multiplier 1–3. The estimates never change lifecycle status.

## Movement and uncertainty

Migration 0009 adds a movement timestamp, a smoothed speed and a count capped at two to the current rider position row. The existing conditional GPS upsert calculates the sample against the winning previous row under its lock. Observation time is used when both pings carry it. Server receipt time is used when neither does. A clock-source switch clears speed evidence. A receipt gap over 30 s starts a new movement window. A rejected ping changes none of the evidence.

A useful pair has an advance in server receipt, a 2–30 s sample interval, at least 10 m of separation and displacement divided by elapsed seconds at most 18 m/s (64.8 km/h). Short intervals, same coordinates and small differences leave the old movement evidence to age naturally. An implausible jump clears the speed but can still update position. Each valid speed is clamped to 2.5–10 m/s (9–36 km/h) and blended as 0.35 × sample + 0.65 × previous. A missing or aged previous estimate is seeded with 5 m/s. Two useful samples and movement within the last 25 s are required to use the EMA. All other ordinary travel uses the configured baseline.

Fresh GPS with no qualifying movement for 25 s in the current rider stage signals STALLED. The current rider leg uses a 2.5 m/s fallback plus the elapsed stalled evidence in seconds. After 90 s the estimate becomes unavailable until there is sufficient movement evidence again. This is a lack-of-progress signal and GPS quality can contribute to it. At receipt age 60 s, or if the rider is inactive, the stage is RIDER_OFFLINE and the position and estimate are unavailable. GPS_MISSING covers an assigned active rider with no location row. A later valid fix restores location and restarts speed sampling after a long gap.

Remaining seconds are rounded up to a 15 s unit. For MEDIUM confidence, the band adds and subtracts the larger of 30 s and 25% of remaining time. LOW uses the larger of 90 s and 60%. Lower is rounded down and floored at zero, upper is rounded up. MEDIUM requires recent observed speed and one active assignment. Baselines, stalled progress and multiple active assignments use LOW. The bands are heuristic and uncalibrated. The existence check for another assignment uses the live rider-slot index. Only confirmed, consistent active routes supply a delivery sequence. Independent assignments retain the direct estimate with a low-confidence multiple-assignment diagnostic.

For example, a rider 500 m from pickup at 6 m/s with 1,000 m from pickup to customer has 112.5 s to pickup (500 × 1.35 ÷ 6) and 270 s of customer travel (1,000 × 1.35 ÷ 5). Adding 45 s to collect and 30 s to hand off gives 457.5 s. That rounds to 465 s with MEDIUM bounds of 345–585 s. At 10:00:00 UTC the displayed arrival would be 10:07:45 UTC.

## Confirmed shared deliveries

The [tracking projection](../apps/api/src/tracking/route.ts) checks active membership, exactly two accepted slots, payment and pickup state. The database constrains the remaining stop sequence. One statement starts at the fresh rider position, follows the stored stops through the customer's handoff, and returns only the sum of spheroidal legs, service counts and an internal version. The calculation uses the current effective speed for the whole prefix. It applies the detour once, adds 45 s per collection and 30 s per handoff, adds any stall allowance once and rounds up once. A completed pickup disappears even if the rider collected out of the suggested order. The planner runs when guidance changes. A GPS update changes the first leg and can change speed.

For example, take a rider travelling at 5 m/s with successive legs of 100, 200, 700 and 300 m. The two pickups precede both handoffs. At 10:00 UTC the estimates are as follows.

| Customer | Travel through own delivery | Services                  | Total before rounding | Remaining | Arrival  |
| -------- | --------------------------- | ------------------------- | --------------------- | --------- | -------- |
| A        | 1,000 m × 1.35 ÷ 5 = 270 s  | 45 + 45 + 30 = 120 s      | 390 s                 | 390 s     | 10:06:30 |
| B        | 1,300 m × 1.35 ÷ 5 = 351 s  | 45 + 45 + 30 + 30 = 150 s | 501 s                 | 510 s     | 10:08:30 |

Both estimates use LOW confidence. A longer first leg, slower speed, extra stop or a new sequence can increase the estimate. The original planner duration is a formation snapshot. Current arrival times can differ from that snapshot. A missing or contradictory plan with multiple assignments uses the existing conservative fallback. Once only one assignment remains the direct model resumes. Missing or stale GPS, a prolonged stall and terminal states retain their existing precedence.

## Consumer contract

The owning customer receives an ETA object in both GET order and the SSE snapshot. It contains stage, method, reason, confidence, remaining_seconds, lower_seconds, upper_seconds, estimated_arrival_at and updated_at. An estimate has method GEOGRAPHIC_ESTIMATE and an arrival timestamp derived from the database calculation time and rounded seconds. UNAVAILABLE uses null timing and confidence with a reason code. ACTUAL uses zero bounds and the delivery event timestamp. The absolute arrival lets clients display a local countdown between frames.

One calculation serves each watched order/customer pair per batched read. The gateway emits an eta patch if stage, method, confidence or reason changes, or if the rounded remaining or upper bound changes by at least 30 s or 60 s respectively since the last publication. A change in the optional shared_delivery flag also triggers a patch. A route revision publishes a changed rounded duration even for a 15 s difference. A new timestamp alone triggers no patch. Position changes can move the estimate in either direction. One ten-second reconciliation covers prep, dispatch and stall thresholds. The shared 250 ms sweep also schedules a read at GPS expiry. No ETA calculation writes to the database. Delivery and cancellation include explicit ETA on the terminal event before EOF. [SSE event and reconnect contract](TRACKING.md).

ETA patches leave Last-Event-ID at the prior frame. Any API can replay later durable lifecycle transitions and recover a current ETA snapshot. Interim ETA history is ephemeral. Persisted assignment and GPS evidence support consistent estimates under equivalent inputs across instances. Separate reconciliation times can result in slightly different estimates.

## Limits

A geographic estimate can be poor around barriers or for long trips. Two points measure displacement between fixes. They cannot establish traffic conditions, progress along a road or an accurate total route length. Dense sub-two-second pings and small displacements may leave insufficient speed evidence. Shared custody contributes uncertainty and never implies a committed delivery sequence. Future route legs can replace the current scalar travel inputs once a sequence exists. Evaluator confirmation of the additive ETA event and fields remains open.

## Measured HTTP example

The 100-stream run's separate workflow used signed payment, a standalone worker, authenticated tracking and pings sent to two production API processes. Pickup and delivery positions were read from the order snapshots. The dates below are actual SSE fields from that run. Distances and current speed were collected from a diagnostic read on each step. The ETA on a two-leg route uses 5 m/s for the future restaurant-to-customer leg. The offline test moved the stored receipt near the 60-second boundary, then waited for the shared sweep without sending a ping. Pings simulate movement and the run measures behavior, with no ground-truth prediction error.

| Lifecycle and ETA stage          | Geographic metres | Rider speed or fallback | Remaining seconds | Arrival on 22 Dec 2026 (UTC) | Confidence | SSE       |
| -------------------------------- | ----------------: | ----------------------- | ----------------: | ---------------------------- | ---------- | --------- |
| PLACED, awaiting payment         |                 — | —                       |                 — | —                            | —          | snapshot  |
| PLACED, paid                     |             1,329 | 5 m/s baseline          |             1,215 | 16:33:11.693                 | LOW        | eta       |
| ACCEPTED                         |             1,329 | 5 m/s baseline          |             1,125 | 16:31:41.796                 | LOW        | eta       |
| READY, waiting                   |             1,329 | 5 m/s baseline          |               645 | 16:23:41.877                 | LOW        | eta       |
| READY, assigned                  |             1,517 | 5 m/s baseline          |               495 | 16:21:12.241                 | LOW        | eta       |
| READY, approaching pickup        |             1,395 | 7.89 m/s EMA            |               450 | 16:20:37.390                 | MEDIUM     | eta       |
| READY, reconnected on second API |             1,395 | 7.89 m/s EMA            |               450 | 16:20:37.508                 | MEDIUM     | snapshot  |
| PICKED_UP                        |             1,395 | 7.89 m/s EMA            |               270 | 16:17:37.587                 | MEDIUM     | eta       |
| PICKED_UP, approaching customer  |             1,240 | 8.63 m/s EMA            |               225 | 16:17:02.712                 | MEDIUM     | eta       |
| PICKED_UP, offline               |                 — | —                       |                 — | —                            | —          | eta       |
| PICKED_UP, GPS resumed           |             1,235 | 5 m/s baseline          |               375 | 16:19:35.093                 | LOW        | eta       |
| DELIVERED                        |                 — | —                       |                 0 | 16:13:20.122                 | —          | completed |

The stream closed after the completed frame. PostgreSQL restart failed the stream closed, then replay and live payment recovered. SIGTERM closed the open stream and exited successfully. The restarted API resumed from the saved cursor.

## Realtime benchmark

The Phase 6A baseline and Phase 6B reruns used the same two-API harness and 100 moving riders, with 13 ping waves spaced at about five seconds. Terminal lifecycle events were verified for every subscriber. Values are milliseconds and use p50 / p95 / p99. The first snapshot includes connection setup, auth and the new ETA projection. For movement-correlated ETA latency, the harness uses same-stage ETA frames following a location frame whose database receipt is within one second of the calculation time. This heuristic excludes slower independent reconciliations. One client pauses reading for twelve seconds. Timing uses one monotonic client clock. [Phase 6A fixtures and baseline](TRACKING.md#phase-6a-measurements-on-22-december-2026-ist).

| Run     | Initial snapshot         | Ping start → location  | HTTP confirmation → location | Ping start → correlated ETA    |
| ------- | ------------------------ | ---------------------- | ---------------------------- | ------------------------------ |
| 6A, 100 | 143.07 / 180.17 / 188.52 | 41.08 / 69.57 / 119.41 | 22.79 / 46.13 / 104.16       | —                              |
| 6B, 100 | 180.25 / 245.20 / 273.85 | 52.68 / 80.96 / 140.72 | 27.42 / 48.09 / 60.40        | 51.21 / 76.04 / 108.95 (427)   |
| 6A, 300 | 248.97 / 325.73 / 338.44 | 43.69 / 67.94 / 107.86 | 23.84 / 46.85 / 81.42        | —                              |
| 6B, 300 | 501.86 / 627.72 / 654.42 | 62.90 / 92.98 / 142.41 | 28.89 / 52.84 / 65.84        | 61.24 / 85.29 / 132.88 (1,368) |

| Streams | Duration | Accepted GPS writes | Location frames | ETA patches | Lifecycle frames | Unexpected disconnects | Sampled pooled / active / listening peak | Peak sampled API A / API B / DB MiB |
| ------: | -------: | ------------------: | --------------: | ----------: | ---------------: | ---------------------: | ---------------------------------------- | ----------------------------------- |
|     100 | 61.184 s |               1,300 |           1,300 |         527 |              200 |                      0 | 20 / 7 / 2                               | 60.51 / 84.54 / 212.50              |
|     300 | 61.264 s |               1,300 |           3,900 |       1,668 |              600 |                      0 | 20 / 3 / 2                               | 70.17 / 86.26 / 218.60              |

After terminal EOF, each run had 15 idle pooled sessions, zero active and two process listeners. Container cleanup succeeded. The 100- and 300-stream SIGTERM checks exited 0 in 921.52 ms and 951.61 ms. Both resumed persisted state after API and database restarts.

The first 100-stream trial had confirmation-to-location p95 of 120.07 ms. The customer read was consolidated from a repeatable-read transaction with separate retrieval into one snapshot, and the benchmark's ETA correlation was narrowed to exclude independent time-based changes. The rerun's 48.09 ms is 1.96 ms slower than the 100-stream baseline. The 300-stream confirmation p95 increased by 5.99 ms and admission p95 increased by 302 ms. The initial 64-key EXPLAIN sample took 78.53 ms, while warmed plans in the final runs took 6.78 and 11.20 ms. The new read evaluates spheroidal legs, an indexed live-slot check and a larger snapshot. Warm plans use the rider location primary key, the live-slot index and the order event composite key. Small fixture tables use sequential scans. The gap between cold and warm results suggests startup overhead, with connection setup, authorization, spatial work and serialization all included in the observed admission time. The experiment did not isolate their individual effects.

Ordinary owning-customer GET p95 during the final workloads was 22.74 ms and 25.07 ms versus 9.89 ms and 9.41 ms in Phase 6A. GET now serves the authorized estimate and its evidence from one SQL statement. Database memory samples were higher than the baseline (149.70 and 127.20 MiB). Sampling is sparse and includes Docker and PostgreSQL caches. The results leave cold admission and memory as measured trade-offs. The pool sizes, timeouts and batch limits are unchanged.

Run disk summaries are distinct artifacts under the ignored local .tools directory. The final evidence directories are phase5c-1797955963727-eef16357-c43c-430d-b0ba-d8f43f1a6a54 (100 streams) and phase5c-1797956095251-22f54480-79a1-4584-903c-2cf56752306c (300 streams), each containing summary.json. The shared harness retains its original directory naming.

### Location regression

The production-image location benchmark accepted all 1,200 cadence pings across 100 riders, with p50/p95/p99 of 13.84/22.50/40.53 ms. The Phase 4 comparison measured 11.37/15.52/21.12 ms. The 100-way concurrent write to one rider retained the newest point after five accepted and 95 stale responses. On the 10,000-rider fixture, execution at 300 m and 20 km took 2.767 ms and 64.784 ms respectively with the existing indexes. [Location workload and historical comparison](GEOSPATIAL.md).
