# Matched batching and tracking measurements

These are local synthetic experiments. The route planner compares against sequential trips. The execution benchmark compares against independent riders who choose the nearest legal stop, including an immediate second pickup. These comparators answer different questions. All distances are simulated geographic metres. No road distance or production fleet outcome was measured.

## Reproduce

Use Node 24.24.0, pnpm 10.34.10 and local Docker. Each run creates an isolated PostgreSQL/PostGIS database, two production API containers and a standalone worker with its ordinary two lanes. The harness enables pg_stat_statements only in the disposable stack. Each result gets an independent ignored .tools directory. Use the same image tag for both modes.

```powershell
docker build -t tomato-live-api:phase8b .
foreach ($scenario in 'nearby','mixed','opposite','single') {
  foreach ($seed in 17,29) {
    $modes = if ($seed -eq 17) { 'off','on' } else { 'on','off' }
    foreach ($mode in $modes) {
      pnpm batching:bench $scenario $seed $mode
      if ($LASTEXITCODE -ne 0) { throw 'Benchmark failed' }
    }
  }
}
pnpm tracking:bench 100 --batching
pnpm tracking:bench 300 --batching
```

The local host ran Windows 11 x64, Intel Core i5-11400H and Docker Desktop Engine 29.6.2 with 7.579 GiB available to the Linux containers. Both modes use the same production build, PostgreSQL 17.12, PostGIS 3.7.0, unchanged pools and timeouts, 12 parallel clients and the same service model. The local environment includes other workloads. These are single observations per seed and mode.

## Workload and timing

The harness provisions 100 riders, 300 distinct customers and ten restaurants for nearby and capacity-one runs. Mixed and opposite runs use 100 isolated restaurants, one per rider within the dispatch radius. The seeded sequence sets destination distances, approximately 1 km from the restaurant. All riders start 111 m south of their restaurant. Nearby destinations are north. Mixed reverses the second order for half the sites. Opposite reverses every second order. Single limits capacity to one. Restaurant and customer IDs are newly issued. Equal-distance rider ties can therefore change assignment membership between runs.

All orders use real checkout, signed payment, restaurant acknowledgement and 300 concurrent customer streams. The first 100 orders become READY, then the second 100 when capacity permits. The worker issues offers and riders accept them. The remaining orders become READY while all slots are occupied. The harness verifies a miss for each queued order before releasing slots. It waits for offers in each wave and accepts all available work. Capacity two can pair additional orders in the final wave. Capacity one takes three waves.

At each stop the rider reads current guidance. When available, the rider follows the next confirmed stop. Otherwise the rider chooses the nearest legal pickup or delivery using the same geographic model, breaking ties by fixture index. The rider continues from the last position after delivery. The harness posts movement and performs the corresponding HTTP transition. Each leg counts once using the planner's spherical distance. Simulated time adds 1.35 × metres ÷ 5, then 45 s per pickup or 30 s per handoff. The simulated clock runs per rider from the common start, without queue idle time. Pickup and delivery times include service. The real database clock governs offer deadlines and GPS freshness. Stop-to-stop pings compress travel and can reset observed speed. The sustained test separately exercises regular movement.

Wall time begins before READY and ends after terminal stream delivery. It includes worker polling, queue waits, HTTP, SSE and one resource sample. It excludes setup, checkout, opening streams, SQL reconciliation and cleanup. First-offer latency uses the database READY and offer timestamps. The initial cohort excludes orders deliberately blocked by capacity. Confirmation time includes the second acceptance request and its transaction. It cannot isolate planner CPU. Partner ETA time starts at that request and ends when the other owner's ETA arrives. GPS timing starts at the request and ends on decoding the matching location. The client reads streams in sequence for each rider, which can add reader delay.

## Fixture checks

The initial ten-site mixed runs revealed an assignment effect. Equal-distance riders filled two slots before all riders received one, pairing many same-direction orders. With seed 17 the control travelled 227.964 km (146 opportunities) and enabled travelled 232.005 km (144 confirmations). With seed 29 the distances were 221.869 and 234.485 km (149 control opportunities and 143 confirmations). A ten-site opposite control for seed 17 travelled 221.687 km with 149 opportunities. The enabled counterpart used 100 sites, so that initial control has no matched comparison. The revised direction fixtures isolate one rider per site. The ten-site nearby and single runs retain contention and tie effects.

An initial trial failed validation because the evaluator requires an explicit centre. The next trial read the initial assignment position as movement. The third assumed every rider took one order in the last wave. The fourth counted READY in the two-event pickup and delivery expectation. These trials remain in separate local summaries. The final harness supplies the centre, consumes the assignment location, follows actual reservations and counts only pickup and completion. The SQL checks use the known initial cohort because dispatch resets its miss counter on success.

## Results

| Scenario | Seed |  Off km |   On km | Change | Off / on m per order | Pairs / opportunities (on) | Shared orders | Planned saving km | Wall off / on s |
| -------- | ---: | ------: | ------: | -----: | -------------------: | -------------------------: | ------------: | ----------------: | --------------: |
| nearby   |   17 | 219.537 | 223.914 | +1.99% |      731.79 / 746.38 |                    148/148 |         98.7% |           302.294 |   11.34 / 10.97 |
| nearby   |   29 | 226.206 | 225.984 | -0.10% |      754.02 / 753.28 |                    147/147 |         98.0% |           300.087 |   10.38 / 11.70 |
| mixed    |   17 | 424.974 | 424.974 |  0.00% |    1416.58 / 1416.58 |                     50/100 |         33.3% |           102.133 |   12.88 / 12.77 |
| mixed    |   29 | 425.445 | 425.445 |  0.00% |    1418.15 / 1418.15 |                     50/100 |         33.3% |           102.111 |   10.88 / 12.28 |
| opposite |   17 | 527.107 | 527.107 |  0.00% |    1757.02 / 1757.02 |                      0/100 |          0.0% |             0.000 |   11.97 / 14.25 |
| opposite |   29 | 527.557 | 527.557 |  0.00% |    1758.52 / 1758.52 |                      0/100 |          0.0% |             0.000 |   13.50 / 12.46 |
| single   |   17 | 527.454 | 527.221 | -0.04% |    1758.18 / 1757.40 |                        0/0 |          0.0% |             0.000 |   14.41 / 14.78 |
| single   |   29 | 527.604 | 527.752 | +0.03% |    1758.68 / 1759.17 |                        0/0 |          0.0% |             0.000 |   11.87 / 12.58 |

The nearest-stop control already combines co-located pickups. In the isolated mixed and opposite runs, travel matched to the displayed precision. The nearby runs varied from 0.10% less to 1.99% more travel with guidance. Even the capacity-one control varied slightly due to allocation ties. The data provide no consistent distance benefit over the nearest-stop baseline. Planner savings are relative to sequential trips, where a rider returns for the second collection.

The change is enabled minus disabled, divided by disabled. An opportunity is the second acceptance while another order is active. Each confirmed pair contains two eligible orders. The formation rate uses these opportunities as denominator. Capacity one has no opportunities. Shared orders count both members of a completed pair divided by 300. Planned saving sums the original decision once per route, regardless of later revisions. The mean predicted delay per member was 60 s and the maximum was 75 s in the runs with confirmed pairs.

Each run recorded 300 creations, acceptances and deliveries, 600 pickup and completion frames, and zero cancellations, backlog, duplicate assignments, slot overlaps, capacity violations, orphans, invalid memberships, active routes, occupied slots or unexpected HTTP errors. The SQL audit checked historical reservation intervals against slot capacity and route creation against each member's acceptance and resolution. Each confirmed route dissolved on first delivery and both members finished. The blocked cohort was 100 orders with capacity two and 200 with capacity one. No test injects a cancellation into the travel comparison.

The enabled mixed runs each rejected 50 pairs. Each enabled opposite run rejected 100. Every rejected pair yielded three distinct sequence classifications, SEQUENTIAL, EXISTING_ORDER_DELAY and NEW_ORDER_DELAY. The counts overlap because they describe different candidate routes for one pair. Nearby confirmed all opportunities. The control mode skips formation checks.

## Latency and resources

Triples are p50 / p95 / p99 in milliseconds. Offer timing uses the initial cohort. All 300 acceptances, 600 guidance reads and 300 snapshots per run are measured. Confirmation and partner updates cover confirmed pairs only.

| Scenario, seed, mode | First offer         | Accept           | Confirm        | Guidance      | Partner ETA     | Snapshot         | GPS to location |
| -------------------- | ------------------- | ---------------- | -------------- | ------------- | --------------- | ---------------- | --------------- |
| nearby 17 off        | 211.7/481.4/484.2   | 16.3/30.5/35.8   | —              | 6.7/31.1/50.1 | —               | 35.5/62.7/91.9   | 38.4/85.0/318.2 |
| nearby 17 on         | 250.1/499.0/506.7   | 22.7/33.9/39.6   | 24.0/32.4/34.9 | 6.4/12.0/36.3 | 52.1/66.2/71.3  | 36.7/83.1/120.2  | 37.9/45.7/51.4  |
| nearby 29 off        | 234.2/497.3/503.3   | 17.3/29.9/34.5   | —              | 6.1/10.1/30.9 | —               | 37.6/84.1/125.5  | 36.7/42.8/53.2  |
| nearby 29 on         | 205.1/471.7/481.0   | 25.5/59.0/82.3   | 26.0/57.1/86.8 | 8.0/15.2/54.2 | 56.6/94.7/108.8 | 37.2/91.6/154.7  | 41.9/56.6/93.3  |
| mixed 17 off         | 301.1/606.5/611.4   | 23.0/71.5/113.5  | —              | 7.3/17.5/41.0 | —               | 43.5/88.1/129.8  | 39.6/50.6/64.6  |
| mixed 17 on          | 355.0/566.8/575.1   | 19.6/34.3/41.2   | 20.3/31.3/39.5 | 8.3/20.5/37.0 | 48.8/64.1/66.5  | 48.1/127.5/198.4 | 42.2/83.4/121.7 |
| mixed 29 off         | 283.3/415.9/420.7   | 18.6/31.6/37.6   | —              | 6.3/10.9/47.9 | —               | 37.4/79.3/95.4   | 37.6/43.1/55.0  |
| mixed 29 on          | 331.2/589.6/598.1   | 21.9/41.1/52.0   | 23.2/31.4/33.1 | 6.9/11.8/54.3 | 51.0/67.8/78.9  | 38.6/92.4/143.0  | 38.8/48.1/74.3  |
| opposite 17 off      | 193.2/464.1/468.8   | 18.6/25.0/28.7   | —              | 6.8/12.5/52.0 | —               | 38.9/73.7/103.7  | 38.0/49.8/69.3  |
| opposite 17 on       | 440.9/1038.3/1079.0 | 26.5/45.0/56.7   | —              | 6.7/28.5/43.4 | —               | 40.6/97.5/124.5  | 38.2/69.2/104.8 |
| opposite 29 off      | 280.4/426.4/428.8   | 36.8/186.7/234.9 | —              | 6.7/14.4/47.4 | —               | 35.8/69.0/111.9  | 37.6/49.2/55.4  |
| opposite 29 on       | 192.4/458.3/467.3   | 19.7/32.7/41.6   | —              | 6.9/25.4/35.6 | —               | 38.6/70.7/101.8  | 38.5/89.8/129.7 |
| single 17 off        | 404.8/421.9/642.2   | 19.4/108.5/172.2 | —              | 7.5/15.2/35.2 | —               | 37.7/73.9/89.6   | 38.0/50.0/54.1  |
| single 17 on         | 477.7/539.8/550.5   | 20.3/172.5/440.3 | —              | 7.3/13.7/37.9 | —               | 40.9/95.7/168.0  | 38.0/48.1/53.0  |
| single 29 off        | 413.2/432.1/434.5   | 20.1/32.0/35.0   | —              | 6.9/10.8/45.5 | —               | 35.8/73.4/90.9   | 37.1/44.6/53.3  |
| single 29 on         | 484.2/512.6/517.0   | 21.2/94.5/312.4  | —              | 7.1/13.1/41.6 | —               | 38.7/81.1/109.0  | 37.8/47.4/57.0  |

Simulated pickup and completion triples are in seconds. All-offer latency includes the capacity-blocked cohort and uses milliseconds. Database calls include worker polling, API requests and observation queries between the statistics reset and final reconciliation. The route count matches SQL containing FROM rider_routes, including reads outside guidance. Each run recorded 600 location writes in the measured window. The 100 initial fixes preceded the reset.

| Scenario, seed, mode | Pickup s            | Completion s         | All offers ms         | DB calls / state reads / route queries | Sessions | API A / B / worker / DB MiB   |
| -------------------- | ------------------- | -------------------- | --------------------- | -------------------------------------- | -------: | ----------------------------- |
| nearby 17 off        | 120.0/837.5/844.9   | 461.7/1178.6/1188.2  | 457.6/6429.1/6732.9   | 19209 / 340 / 341                      |       32 | 117.8 / 117.6 / 50.04 / 263   |
| nearby 17 on         | 120.0/837.8/845.2   | 461.7/1182.4/1189.1  | 476.6/3966.6/4226.7   | 20425 / 310 / 311                      |       33 | 115.7 / 117.5 / 54.64 / 269.8 |
| nearby 29 off        | 120.0/837.8/845.2   | 462.6/1179.9/1188.8  | 469.8/3928.0/4037.0   | 19018 / 306 / 307                      |       33 | 116.8 / 116.6 / 50.44 / 274.8 |
| nearby 29 on         | 120.0/835.9/843.5   | 462.6/1177.5/1185.3  | 436.3/5881.4/6298.7   | 20510 / 332 / 333                      |       31 | 117.3 / 118.5 / 53.66 / 246.6 |
| mixed 17 off         | 120.0/1344.4/1361.4 | 468.2/1655.9/1674.5  | 580.4/6143.7/6230.0   | 19377 / 331 / 332                      |       32 | 118 / 117.8 / 51.13 / 259.6   |
| mixed 17 on          | 120.0/1344.4/1361.4 | 468.2/1655.9/1674.5  | 548.9/7178.7/7716.4   | 20406 / 341 / 342                      |       32 | 121.4 / 118.8 / 53.96 / 264.4 |
| mixed 29 off         | 120.0/1349.2/1363.3 | 468.0/1658.8/1671.3  | 408.4/5907.7/6198.3   | 19273 / 307 / 308                      |       33 | 116 / 117.2 / 51.72 / 265.1   |
| mixed 29 on          | 120.0/1349.2/1363.3 | 468.0/1658.8/1671.3  | 542.8/5952.4/6243.7   | 20213 / 312 / 313                      |       34 | 115.5 / 117.8 / 53.09 / 279.9 |
| opposite 17 off      | 120.0/1354.2/1361.7 | 1010.7/1665.2/1675.2 | 454.4/5954.4/6217.4   | 19465 / 314 / 315                      |       33 | 121.2 / 116.8 / 43.02 / 274   |
| opposite 17 on       | 120.0/1354.2/1361.7 | 1010.7/1665.2/1675.2 | 840.0/5815.0/7548.0   | 20050 / 368 / 369                      |       23 | 120.4 / 117.9 / 49.45 / 252.8 |
| opposite 29 off      | 120.0/1356.6/1368.3 | 1011.8/1666.0/1677.8 | 412.2/5747.0/6188.5   | 19510 / 356 / 357                      |       31 | 118.4 / 115.5 / 43.39 / 248.2 |
| opposite 29 on       | 120.0/1356.6/1368.3 | 1011.8/1666.0/1677.8 | 432.3/6918.9/7938.3   | 20080 / 340 / 341                      |       34 | 115.1 / 117.1 / 49.86 / 284.7 |
| single 17 off        | 708.9/1357.9/1366.3 | 1016.9/1665.5/1675.0 | 3922.3/9688.0/10115.0 | 22605 / 343 / 344                      |       32 | 116.6 / 115.5 / 50.8 / 264.7  |
| single 17 on         | 708.9/1356.3/1367.3 | 1016.8/1667.2/1676.0 | 3767.6/9690.4/10375.2 | 22915 / 327 / 328                      |       32 | 115.9 / 114.5 / 56.79 / 261.5 |
| single 29 off        | 706.6/1358.4/1371.0 | 1014.0/1669.9/1681.9 | 3630.6/7740.8/7894.7  | 22367 / 313 / 314                      |       34 | 115.2 / 114.6 / 60.25 / 284.2 |
| single 29 on         | 706.6/1357.7/1373.0 | 1015.8/1668.0/1681.4 | 4016.3/8264.1/8532.2  | 22202 / 334 / 335                      |       30 | 115.5 / 115.2 / 57.11 / 246.5 |

## Stream regression

Twelve five-second intervals produce 13 waves from 100 riders. Each rider has a confirmed partner. The 100 and 300 subscriptions watch 100 distinct orders across two API processes. The wider run attaches three streams per watched order. One client pauses for 12 seconds. Each watched order is picked up at wave three, its partner at wave five and the watched order is delivered after the last wave. The isolated partner window begins one second after the preceding GPS wave. Each subscriber contributes its first matching ETA. The test also exercises API shutdown and restart, database outage and reconnect. The [Phase 6B benchmark](ETA.md#realtime-benchmark) had single assignments. Phase 8A measured a dispatch burst without a comparable sustained stream run.

| Run            | Snapshot ms          | Ping to location ms | HTTP confirmation to location ms | Partner pickup to ETA ms | 64-key plan ms |
| -------------- | -------------------- | ------------------- | -------------------------------- | ------------------------ | -------------: |
| 6B 100         | 180.25/245.20/273.85 | 52.68/80.96/140.72  | 27.42/48.09/60.40                | —                        |           6.78 |
| 6B 300         | 501.86/627.72/654.42 | 62.90/92.98/142.41  | 28.89/52.84/65.84                | —                        |          11.20 |
| 8B 100         | 123.15/144.57/150.07 | 46.8/85.2/155.03    | 26.54/60.43/91.47                | 56.31/117.58/124.8       |         12.541 |
| 8B 300         | 230.17/266.53/267.86 | 56.87/133.69/213.2  | 32.44/75.16/167.71               | 53.53/87.08/89.8         |          7.447 |
| 8B history 100 | 127.25/164.28/192.93 | 57.8/121.87/180.74  | 31.85/72.76/131.86               | 61.3/85.94/97.49         |          8.508 |
| 8B history 300 | 325.01/424.47/432.08 | 63.68/100.9/182.86  | 38.81/71.01/140.13               | 66.79/99.64/146.37       |          7.632 |

| Run            | Duration s | Locations | Lifecycle | ETA patches | State reads / SQL calls | Pooled / active / listening peak | Peak API A / B / DB MiB |
| -------------- | ---------: | --------: | --------: | ----------: | ----------------------: | -------------------------------: | ----------------------: |
| 8B 100         |      61.09 |      1300 |       200 |         654 |              319 / 8958 |                       20 / 8 / 2 |   69.48 / 117.2 / 236.8 |
| 8B 300         |      61.30 |      3900 |       600 |        2100 |              377 / 9222 |                      20 / 12 / 2 |   84.59 / 110.5 / 237.5 |
| 8B history 100 |      61.19 |      1300 |       200 |         647 |              371 / 9016 |                       20 / 8 / 2 |   63.29 / 108.9 / 254.2 |
| 8B history 300 |      61.25 |      3900 |       600 |        2100 |              375 / 9228 |                       20 / 6 / 2 |   84.29 / 111.9 / 237.5 |

All four runs delivered every expected frame, including 100 or 300 partner ETA updates, with zero unexpected disconnects. Each accepted 1,300 GPS writes. SQL totals include the warmed read, EXPLAIN, sample GETs, worker polling, lifecycle operations and monitoring reads. Tracking, GET and support share the query fingerprint. A single statement serves each gateway batch. The measured count is not a count of subscribers. Memory and pool counts are sampled.

The history runs add 20,000 terminal route rows and 20,000 expired offers. Both plans used rider_routes_active and dispatch_live_slot. The original 100-stream history trial ran the 64-key plan in 9.199 ms, then failed a correlation assertion. The previous location could remain unmatched when a GPS wave produced no ETA. The corrected harness counts the first ETA per subscriber in the isolated partner window. The 300-stream history run recorded every expected update with the original counter.

The first 300-stream ping-to-location p95 was 133.69 ms versus 92.98 ms in Phase 6B. The history run measured 100.90 ms with the same limits. HTTP confirmation to location p95 remained higher at 71.01 ms versus 52.84 ms. The history query ran in 7.632 ms, which leaves client scheduling, request handling and read coalescing in the end-to-end interval. The host load, movement and active work differed across runs. These measurements cannot isolate a cause.
