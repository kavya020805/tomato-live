# Surge-aware dispatch

A short queue at a well-served pickup can claim a shared rider before a neighbourhood with many waiting orders and few free slots. Phase 9 lets the worker move a more pressured order forward by a bounded amount. The selected order still follows the existing [reservation rules](DISPATCH.md#rotation-and-expiration). Prices, payment and custody follow their existing independent workflows. The default is disabled. The public deployment has it enabled since 27 December 2026.

## Demand and supply

[Evidence](../apps/api/src/surge/evidence.ts) comes from one PostgreSQL statement. Its clock and MVCC snapshot cover both sides. A waiting order has a paid READY row, the matching READY sequence, an open dispatch request and no unexpired pending offer. A future retry remains in demand. Only requests due at the statement time count as due. Waiting age is elapsed whole seconds from the original request creation, which records READY. The zone reports the maximum age. Cancellation and assignment close the request. An expired pending offer contributes waiting demand again while its physical slot remains occupied until release commits.

A rider needs an active RIDER account, profile and location received strictly less than 60 seconds ago. Each contributes max(0, capacity − occupied slots). Count every offer with a non-null slot limit, including pending, accepted and overdue reservations. Full riders contribute to the online count with zero slots. The global total sums each rider once.

[Geography](../apps/api/src/surge/policy.ts) uses the order's pickup snapshot and current rider positions. Convert latitude φ and longitude λ to radians and project onto a sphere of radius 6371 km using (cos φ cos λ, cos φ sin λ, sin φ) times the radius. Floor each axis in kilometres to form a cube ID. This handles the date line and poles without a city-specific projection. Each occupied demand cube checks the 125 nearby rider buckets within two indices on each axis. Count a rider once when its chord distance from the cube centre is at most 2 km. Neighbourhoods overlap. The effective supply of two zones can include the same slot, so use the global count for fleet totals.

One kilometre groups nearby pickups while the wider neighbourhood covers riders across cell edges. A point in a cube lies at most 866 m from its centre. Consequently even a rider just across a boundary can serve both sides in the calculation. The 2 km cut can include riders beyond the configured search radius or miss a usable rider. Density near the cut can change abruptly. PostGIS still applies the configured spheroidal radius to each exact pickup.

## Policy and fairness

Pressure equals waiting orders divided by max(available slots, 1). The unit is orders per effective free slot. A single order stays NORMAL even at ratio 1. Zero supply is explicit and receives no boost. This lets a rider outside the neighbourhood but inside the search radius still compete. No smoothing is applied. The minimum demand and refresh period limit reactions to isolated orders and rapid changes.

| Level    | Ratio with at least two orders | Priority advantage with supply |
| -------- | ------------------------------ | ------------------------------ |
| NORMAL   | Below 1                        | 0 s                            |
| ELEVATED | 1 to below 2                   | 5 s                            |
| HIGH     | 2 to below 4                   | 15 s                           |
| CRITICAL | 4 or more                      | 30 s                           |

[Claim](../apps/api/src/dispatch/claim.ts) considers only eligible due work. A fresh snapshot gives expired reservations first access. Otherwise the first 128 rows in due-time, READY-time and UUID order form the window. When boosts exist, rank by READY time minus the applicable seconds, then original READY time and UUID. New arrivals missing from the snapshot have zero boost. Without boosts the original due order applies. Equal effective times favour the older order. A normal order at least 30 seconds older than a new critical order wins their comparison. Retries retain age but must wait for their actual deadline.

The window bounds the sort and limits how far the policy can reach. For example, a critical order at position 129 enters when a predecessor leaves. A locked head is skipped. When the entire window is locked the worker tries the baseline claim. A stale observation, missing data or failed refresh also uses the baseline. Failed expiry or priority SQL rolls back before a fresh baseline transaction. No-match retries start at 500 ms, then 1 s and jittered 1.5–2 s. Contention retries after 100 ms. This is a bound on overtaking among due candidates, with no guaranteed wall-clock service time during overload, lost supply or repeated lock contention.

```mermaid
flowchart TD
  A[READY commits with request] --> B[Worker polls due queue]
  C[Independent pressure read] --> D[Process snapshot]
  D --> B
  B --> E{Fresh evidence and due expiry?}
  E -->|Yes| F[Lock one order and recheck deadline]
  F --> G[Commit release and poll again]
  E -->|No| H[Choose due order by baseline or bounded priority]
  H --> I[Recheck request under order lock]
  I --> J[Rank eligible riders and lock one profile]
  J --> K[Reserve free slot or schedule retry]
  K --> L[Optional batch preview]
```

## Recovery and consistency

The [worker](../apps/api/src/dispatch/worker.ts) runs one refresh loop per enabled process. Lanes share its latest complete snapshot. The next refresh starts a configured interval after completion. The monotonic age starts before the database read and expires at six seconds. Failed reads clear the snapshot. The limit is 10,000 combined waiting orders and online riders plus a clock row. A sentinel beyond that bound fails closed. Worker startup can immediately claim with baseline ordering. Shutdown aborts idle waits and drains the refresh and lanes. Separate workers may differ for up to the snapshot lifetime. Each repeats the read and uses the same conditional writes. The API reads fresh evidence independently.

Only the winning order gets a row lock. A second statement locks its request and rechecks due time and offer state. Concurrent acceptance or cancellation can change eligibility before this check. A valid offer gets rescheduled to its deadline. A due expired offer is resolved and released in a separate commit. The next claim can then reuse the freed slot, subject to rotation and cooldown. A restarted worker sees overdue work through the durable queue. During a critical backlog the expiry pass precedes priority even if all riders are full. Baseline processing still orders by due time during a refresh outage.

The [reservation](../apps/api/src/dispatch/reserve.ts) ranks untried riders first by distance, then UUID. Returning riders follow the existing attempt rotation and 30-second post-expiry cooldown. The chosen profile, account and location are locked before a fresh capacity, GPS and radius check. Unique live order and rider-slot indexes enforce exclusivity. Pressure takes no geographic locks and performs no reservation. Batching previews the chosen rider and confirms compatibility at acceptance. A shared route uses two occupied slots.

## Operations and API

Set `SURGE_ENABLED=true` consistently on the API and worker. `SURGE_REFRESH_MS` is 3000 by default and accepts 2000–5000. Disable to restore baseline scheduling. The flag is independent of `BATCHING_ENABLED`. Refresh logs show zone counts, classifications, slots and duration. Debug decisions include claim and reservation time, snapshot age, boost, wait, outcome and cleanup delay. The changed indicator compares the chosen order to the baseline window head before lock skipping. It can include contention effects. These logs omit actor IDs and positions.

`GET /api/admin/surge?level=CRITICAL&limit=1` uses ADMIN bearer authentication and no-store. [Contract](API_CONTRACT.md#surge-intelligence) and Swagger describe filters and errors. The API's enabled field reflects local configuration. Its snapshot age measures elapsed read and aggregation time. The page is a fresh view, so consecutive pages can change as orders move.

## Worked HTTP example

The seed 9 smoke initially had one NORMAL order. With one online rider and nine paid READY orders the [admin endpoint](API_CONTRACT.md#surge-intelligence) returned this excerpt.

```json
{
  "enabled": true,
  "policy_version": "grid-v1",
  "total_waiting_orders": 9,
  "unique_available_slots": 1,
  "online_riders": 1,
  "zones": [
    {
      "zone_id": "6370:0:0",
      "waiting_orders": 8,
      "due_orders": 8,
      "effective_available_slots": 1,
      "pressure_ratio": 8,
      "level": "CRITICAL",
      "priority_boost_seconds": 30
    },
    {
      "zone_id": "6370:3:0",
      "waiting_orders": 1,
      "due_orders": 1,
      "effective_available_slots": 0,
      "pressure_ratio": 1,
      "level": "NORMAL",
      "priority_boost_seconds": 0
    }
  ]
}
```

The normal pickup was within the 3 km dispatch radius despite having no supply in its 2 km neighbourhood. At offer creation its order had waited 1.259 s. The selected critical order had waited 1.146 s and received a 30 s advantage. Rider distance was 992.96 m. The rider accepted, moved, picked up and delivered. PostgreSQL recorded order `8131f7c9` and rider `b6535d4d` (synthetic ID prefixes) with a COMPLETED offer. Waiting fell to eight. A second offer expired while the worker was stopped. Restart released it 0.790 s after the deadline. With both riders online, all nine orders finished and both slots were free. The smoke made 92 successful HTTP calls. The integration fixture also compares two eligible riders and tests both policies on the same contested queue.

## Reproduction

Use Node 24.24.0, pnpm 10.34.10 and local Linux Docker. Run workloads sequentially. The scripts use disposable databases, synthetic accounts and ephemeral keys. Results go to ignored directories under `.tools`.

```powershell
docker build -t tomato-live-api:phase9 .
pnpm surge:smoke
pnpm surge:plans
foreach ($case in 'concentrated 17','concentrated 23','balanced 17','stream 17') {
  foreach ($mode in 'off','on') {
    $parts = $case.Split(' ')
    pnpm surge:bench @parts $mode
    if ($LASTEXITCODE -ne 0) { throw 'Benchmark failed' }
  }
}
```

## Query plans

The [plan harness](../apps/api/scripts/surge-plans.ts) creates 20,000 closed requests, cancelled orders and expired offers for planner statistics, plus 300 active READY orders and 100 online riders with 200 free slots. The active orders share one cell and all receive a five-second advantage. These historical rows are synthetic index fixtures. The benchmark uses full HTTP histories separately.

Warm `EXPLAIN (ANALYZE, BUFFERS)` on the second execution measured the following SQL statement times. The expiry probe had no due pending offer. The rider query used a 3 km radius.

| Statement         | Execution ms | Observed access                                                                                                       |
| ----------------- | -----------: | --------------------------------------------------------------------------------------------------------------------- |
| Pressure evidence |        1.845 | Bitmap scan on dispatch_due_idx and 300 orders_pkey lookups. Pending and live slot indexes handle occupancy.          |
| Priority claim    |        0.756 | dispatch_due_idx returns 128 rows. Bitmap lookup on orders_pkey, 300 advisory entries, 49 kB sort and one row locked. |
| Expiry probe      |        0.020 | dispatch_rider_pending returns zero rows.                                                                             |
| Nearest candidate |        1.240 | rider_locations_position_gist returns 100 locations. Live slots checked before top-N ranking.                         |

The initial history load and wide statistics collection exceeded the two-second statement timeout. The revised fixture loads active rows first, writes history in 1,000-row batches and analyses the relevant order columns separately. An early plan removed 20,000 rows by sequential order scans. Its evidence and priority queries took 5.593 and 4.601 ms with a different distribution and no boosted orders. Limiting requests alone left a sequential order scan. The revised claim also passes the bounded ID set to the primary key lookup, and the evidence query uses a keyed lateral read. Both plans now avoid scanning historical orders. These are individual local samples. The worker still sends every boosted ID in the snapshot, so larger bursts increase the parameter and hash costs.

## Matched workloads

Windows 11, Intel i5-11400H, Docker Desktop Engine 29.6.2 with 12 logical CPUs and 7.579 GiB for Linux containers. Other local services were running. Each trial used the same Phase 9 production image, PostgreSQL 17.12 and PostGIS 3.7.0, two APIs, two independent single-lane worker processes, twelve parallel clients, batching off and 100 riders with two slots each. These are synthetic results on a larger host than Lightsail.

The [harness](../apps/api/scripts/surge-bench.ts) uses ten stores in two fixed cohorts. All 300 orders use HTTP checkout, signed payment and restaurant acceptance. The first group becomes READY with no online riders. GPS then supplies the fleet. The next group brings the queue to 260. During controlled startup the fixture locks the initial orders until both workers start and, when enabled, publish their first pressure reading. After release, the first 200 offers fill capacity. Forty more hot orders arrive before service resumes. The first offer is held through real expiry. The others are accepted and served in parallel across riders, sequentially per rider. Movement uses pickup and destination pings with compressed travel and periodic refresh. The final offer is retried and delivered.

The concentrated case has 100 older normal orders and 200 hot orders. Initially 160 hot orders face 20 local slots and the 100 older orders face 180. Both groups can reach the shared fleet. The balanced control splits demand and capacity evenly. The labels stay fixed across modes. Seeds fix positions and destinations. HTTP completion order, worker interleaving, UUIDs and retry jitter can vary. The schedule uses the same event barriers rather than fixed wall-clock arrival times. An expired first offer can move between cohorts. The stream variant starts both workers with zero online riders. After at least ten failed searches, all riders report positions. The final 40 orders arrive in eight groups of five as the first 199 assignments finish. The same original READY times and retry deadlines govern recovery.

## Results

C denotes concentrated, B balanced and S supply recovery with eight arrival waves. Each pair used the same seed and image. All eight final trials completed. Each produced 300 paid orders, 300 completed assignments, one additional expired offer, zero cancellations and zero backlog. Each C and B trial made 2,905 successful HTTP calls. Each S trial made 2,906 including a pressure read after GPS recovery. [Reconciliation](../apps/api/scripts/reconcile.ts) found no duplicate assignments, slot overlaps, overcapacity, orphans, overdue reservations, invalid lifecycle transitions or payment mismatches. There were zero routes and 200 free slots at the end of each run. No samples were excluded.

Waits in seconds use nearest-rank p50 / p95 / p99 / maximum from stored READY to first offer or accepted assignment. Each overall sample contains 300 orders. C and S have 100 older and 200 hot orders. B has 150 per cohort.

| Run     | All offers                   | Older offers                 | Hot offers                  |
| ------- | ---------------------------- | ---------------------------- | --------------------------- |
| C17 off | 2 / 6.07 / 6.27 / 6.58       | 1.99 / 6.24 / 6.37 / 6.58    | 2 / 5.96 / 6.16 / 6.26      |
| C17 on  | 2.64 / 7.41 / 7.84 / 8.11    | 7.17 / 7.76 / 8.07 / 8.11    | 2.3 / 2.81 / 2.88 / 2.9     |
| C23 off | 2.24 / 6.56 / 6.81 / 7.17    | 2.22 / 6.55 / 6.63 / 6.81    | 2.24 / 6.58 / 6.9 / 7.17    |
| C23 on  | 3.61 / 9.2 / 10.64 / 10.86   | 8.78 / 10.36 / 10.69 / 10.86 | 3.31 / 3.9 / 4 / 4.02       |
| B17 off | 4.1 / 10.92 / 11.41 / 11.69  | 4.02 / 11.08 / 11.51 / 11.53 | 4.18 / 10.92 / 11.4 / 11.69 |
| B17 on  | 4.33 / 10.61 / 10.97 / 11.31 | 4.08 / 4.68 / 4.78 / 4.79    | 4.64 / 10.7 / 11.19 / 11.31 |
| S17 off | 3.81 / 8.77 / 9.33 / 9.84    | 3.48 / 8.94 / 9.83 / 9.84    | 3.91 / 8.7 / 9.2 / 9.33     |
| S17 on  | 3.89 / 8.6 / 9.78 / 10.1     | 3.54 / 9.75 / 9.79 / 10.1    | 3.92 / 8.36 / 8.48 / 8.51   |

| Run     | All assignments              | Older assignments             | Hot assignments              |
| ------- | ---------------------------- | ----------------------------- | ---------------------------- |
| C17 off | 4.04 / 6.18 / 6.48 / 31.99   | 4.05 / 6.44 / 6.66 / 31.99    | 3.92 / 6.14 / 6.27 / 6.33    |
| C17 on  | 5.68 / 7.97 / 8.09 / 32.02   | 7.37 / 8.04 / 8.22 / 8.27     | 5.67 / 5.69 / 5.86 / 32.02   |
| C23 off | 5.38 / 6.98 / 7.21 / 32.13   | 5.42 / 7.01 / 7.08 / 32.13    | 5.23 / 6.8 / 7.21 / 7.25     |
| C23 on  | 7.46 / 10.56 / 11.42 / 32.83 | 10.38 / 10.71 / 11.42 / 11.45 | 7.33 / 7.57 / 7.77 / 32.83   |
| B17 off | 8.65 / 11.92 / 12.99 / 33.74 | 8.67 / 11.98 / 12.22 / 33.74  | 8.51 / 11.64 / 13.04 / 13.05 |
| B17 on  | 8.38 / 11.41 / 11.5 / 33.55  | 8.27 / 8.6 / 8.78 / 33.55     | 8.55 / 11.45 / 11.5 / 11.51  |
| S17 off | 7.41 / 9.83 / 10.13 / 33.25  | 7.44 / 9.98 / 10.14 / 33.25   | 7.34 / 9.65 / 9.81 / 9.83    |
| S17 on  | 7.13 / 10.01 / 10.2 / 33.48  | 7.16 / 10.2 / 10.88 / 33.48   | 7.12 / 9.7 / 9.81 / 9.84     |

| Run     | Older in first 200 | Over 5 s older / hot | Over 15 s total | Pickup metres p50 / p95 | Expiry lag ms | Clear s | Orders/s |
| ------- | ------------------ | -------------------- | --------------- | ----------------------- | ------------- | ------- | -------- |
| C17 off | 90                 | 10 / 50              | 0               | 1668.4 / 2589.04        | 15.6          | 30.25   | 9.92     |
| C17 on  | 40                 | 60 / 0               | 0               | 1727.16 / 2618.65       | 72.8          | 30.37   | 9.88     |
| C23 off | 92                 | 8 / 52               | 0               | 1667.78 / 2591.36       | 91.2          | 30.43   | 9.86     |
| C23 on  | 40                 | 63 / 0               | 0               | 1706.35 / 2619.52       | 209.6         | 30.45   | 9.85     |
| B17 off | 124                | 48 / 34              | 0               | 1037.33 / 2142.09       | 164.6         | 30.70   | 9.77     |
| B17 on  | 150                | 0 / 60               | 0               | 1463.44 / 2173.58       | 202.1         | 30.58   | 9.81     |
| S17 off | 87                 | 13 / 47              | 0               | 1672.4 / 2589.72        | 157.4         | 30.56   | 9.82     |
| S17 on  | 78                 | 22 / 38              | 0               | 1676.48 / 2596.25       | 171.2         | 30.67   | 9.78     |

The concentrated hot cohort's p95 first offer fell by 3.15 and 2.68 seconds. The older median rose by 5.18 and 6.56 seconds. The first wave served 90 and 92 older orders in the baseline and 40 and 40 with surge. The number of older orders waiting over five seconds changed from 10 and 8 to 60 and 63. Overall assignment p95 rose from 6.18 to 7.97 seconds and from 6.98 to 10.56 seconds. The oldest first-offer wait among older orders rose from 6.58 to 8.11 seconds and from 6.81 to 10.86 seconds. The held first offer dominates clearance and maximum assignment time. The balanced hot p95 changed from 10.92 to 10.7 seconds. When both initial boosts are five seconds, original READY time can still change retry order relative to the baseline.

In the recovery workload the initial snapshot had zero free slots. The enabled workers recorded 39 boosted offers ahead of the due head. The hot p95 was 8.7 seconds off and 8.36 on. The older median was 3.48 seconds off and 3.54 on. A refresh can miss a short interval of available capacity. A worker can fill slots immediately on GPS recovery and observe zero supply again by the next refresh. This limits the effect of pressure in short bursts. The earlier recovery run recorded zero boosted choices under the same arrival schedule. Contention and local load also affect waits.

## Worker cost

Times in milliseconds show p50 / p95 / p99 / max for non-idle claims, reservation attempts and worker refreshes. The reservation samples include contention and empty searches. Claims include cleanup and stale rechecks. Changed counts boosted offers that differed from the pre-lock due head. A skipped lock or earlier retry can also change the head, so use the fixed first-wave counts above for the direct comparison. PostgreSQL calls include the clients, workers and harness after resetting statistics at dispatch startup. Evidence calls include the final admin read.

| Run     | Claim n and ms                    | Reserve n and ms                   | Refresh n and ms                     | Changed | Unavailable | Worker offers | SQL calls | Evidence calls |
| ------- | --------------------------------- | ---------------------------------- | ------------------------------------ | ------- | ----------- | ------------- | --------- | -------------- |
| C17 off | 647 · 0.45 / 1.13 / 2.85 / 6.08   | 645 · 2.63 / 8.75 / 17.81 / 28.4   | 0                                    | 0       | 220         | 156 / 145     | 16920     | 1              |
| C17 on  | 638 · 2.43 / 6.19 / 7.55 / 10.95  | 568 · 3.67 / 9.36 / 15.9 / 25.02   | 22 · 2.71 / 64.05 / 94.29 / 94.29    | 160     | 220         | 149 / 152     | 17433     | 23             |
| C23 off | 654 · 0.63 / 1.2 / 1.76 / 3.59    | 650 · 3.5 / 7.97 / 16.18 / 34.92   | 0                                    | 0       | 220         | 153 / 148     | 16908     | 1              |
| C23 on  | 681 · 3.34 / 9.68 / 11.42 / 12.61 | 614 · 4.71 / 11.41 / 17.36 / 44.59 | 22 · 6.88 / 73.89 / 110.83 / 110.83  | 164     | 269         | 151 / 150     | 17636     | 23             |
| B17 off | 729 · 1.09 / 2.26 / 4.01 / 11.81  | 725 · 6.87 / 16.8 / 31.98 / 104.2  | 0                                    | 0       | 298         | 158 / 143     | 17242     | 1              |
| B17 on  | 729 · 3.6 / 10.78 / 12.62 / 16.37 | 660 · 4.72 / 11.45 / 24.08 / 42.55 | 22 · 7.72 / 108.24 / 142.8 / 142.8   | 120     | 301         | 151 / 150     | 17958     | 23             |
| S17 off | 631 · 1.03 / 1.76 / 2.45 / 5.32   | 626 · 6.36 / 10.93 / 18.41 / 83.22 | 0                                    | 0       | 196         | 149 / 152     | 16907     | 2              |
| S17 on  | 577 · 2.55 / 4.8 / 7.06 / 9.91    | 576 · 4.74 / 12.17 / 20.63 / 42.91 | 22 · 7.75 / 103.83 / 114.77 / 114.77 | 39      | 196         | 149 / 152     | 17348     | 24             |

Docker sampled CPU and memory once at first-wave saturation. Each cell gives CPU percent and MiB for the two APIs, two workers and database. Session counts include the measurement connection. These point samples give no peak or production sizing guarantee.

| Run     | Active / total sessions | API A           | API B           | Worker A        | Worker B        | Database        |
| ------- | ----------------------- | --------------- | --------------- | --------------- | --------------- | --------------- |
| C17 off | 1 / 32                  | 0.00% 108.5MiB  | 0.00% 112.4MiB  | 4.31% 39.91MiB  | 3.97% 40.76MiB  | 13.20% 182.4MiB |
| C17 on  | 1 / 32                  | 0.00% 101.3MiB  | 0.00% 112MiB    | 3.97% 42.44MiB  | 4.79% 43.31MiB  | 29.27% 180MiB   |
| C23 off | 2 / 32                  | 0.00% 101.1MiB  | 0.00% 111.3MiB  | 5.89% 40.49MiB  | 5.47% 41.3MiB   | 20.37% 183.9MiB |
| C23 on  | 2 / 33                  | 15.53% 52.48MiB | 0.00% 107.8MiB  | 12.98% 44.3MiB  | 12.87% 42.14MiB | 32.45% 184.7MiB |
| B17 off | 2 / 29                  | 0.00% 52.09MiB  | 20.36% 53.51MiB | 11.95% 41.38MiB | 14.76% 40.61MiB | 33.79% 172.5MiB |
| B17 on  | 2 / 32                  | 21.21% 55.54MiB | 16.66% 55.84MiB | 16.07% 42.84MiB | 13.17% 42.8MiB  | 45.05% 181.6MiB |
| S17 off | 2 / 31                  | 0.00% 112.2MiB  | 12.87% 56.21MiB | 11.83% 41.89MiB | 3.83% 40.3MiB   | 32.17% 179.5MiB |
| S17 on  | 3 / 32                  | 0.02% 111.4MiB  | 0.02% 109.7MiB  | 11.72% 41.5MiB  | 11.02% 41.42MiB | 38.53% 183.8MiB |

## Earlier trials

The first eight completed trials used the original claim query before the plan review. The initial smoke selected a critical order after 1.020 s against 1.072 s of normal waiting. The rider was 982.66 m away and the restarted worker released the expired reservation 0.668 s after its deadline. The table retains those observations separately. Each completed 300 deliveries with one expiry and zero reconciliation violations. The original smoke delivered nine orders and released one expired slot after restart. The final measurements above use the indexed query in bf71401.

| Scenario     | Seed | Mode | Older in first 200 | Hot p95 s | Older median s | All p95 s | Changed | Claim p95 ms | Expiry lag s |
| ------------ | ---- | ---- | ------------------ | --------- | -------------- | --------- | ------- | ------------ | ------------ |
| concentrated | 17   | off  | 90                 | 6.51      | 2.25           | 6.59      | 0       | 1.03         | 0.169        |
| concentrated | 17   | on   | 40                 | 1.92      | 6.07           | 6.41      | 160     | 3.26         | 0.218        |
| concentrated | 23   | off  | 92                 | 6.34      | 2.04           | 6.34      | 0       | 1.18         | 0.229        |
| concentrated | 23   | on   | 40                 | 2.02      | 4.61           | 6.17      | 207     | 3.44         | 0.092        |
| balanced     | 17   | off  | 125                | 6.36      | 2.36           | 6.62      | 0       | 0.9          | 0.086        |
| balanced     | 17   | on   | 150                | 6.35      | 2.36           | 6.27      | 144     | 3.82         | 0.170        |
| stream       | 17   | off  | 87                 | 7.38      | 2.52           | 7.44      | 0       | 1.79         | 0.011        |
| stream       | 17   | on   | 79                 | 7.19      | 2.72           | 7.19      | 0       | 3.12         | 0.022        |
