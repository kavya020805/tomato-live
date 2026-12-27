# Competition simulator

`pnpm simulator` runs synthetic customers, restaurants and riders against the real API, the real dispatch worker and a disposable PostgreSQL database. It then checks the database history independently and writes a report. It has three uses: repeat the evaluator workload, produce verification evidence, and give the coming frontend a safe source of activity.

Phase 11A built the tool. Phase 11B added fair pickup order, the demand checkpoint, fault scenarios and the replay export. [Competition results](COMPETITION_RESULTS.md) has the measured runs.

## Quick start

Use the pinned Node and pnpm versions and local Docker.

```powershell
pnpm simulator --profile g2 --all-features --build            # 200 orders, 100 riders
pnpm simulator --profile competition --all-features --build   # 300 orders in 120 seconds
pnpm simulator --profile throughput --all-features            # Short synthetic trips
pnpm simulator --profile recovery --all-features              # Deliberate faults
pnpm simulator --profile smoke
pnpm simulator --help
```

`--build` builds the image from the current checkout. Leave it out to reuse the last image.

Run large profiles one at a time. Each run starts its own containers, prints its configuration, and removes the containers at the end. Reports go to the ignored `.tools/simulator/<run-id>/`.

| Exit code | Meaning                                                                        |
| --------: | ------------------------------------------------------------------------------ |
|         0 | Every order finished and every check passed                                    |
|         1 | A correctness, HTTP, tracking or support check failed                          |
|         2 | The configuration or target was refused. Nothing started                       |
|         3 | The run ended early for another reason, without a recorded correctness failure |
|       130 | Interrupted, with every invariant still intact                                 |

## Architecture

```mermaid
flowchart LR
    subgraph P[Simulator process]
        S[Seeded scenario] --> O[Order scheduler]
        O --> C[Customers and restaurants]
        R[Riders] --> H
        C --> H[Bounded HTTP client]
        T[SSE collector]
        A[Admin sampler] --> H
        V[Reconciliation] --> E[Report]
        M[Metrics and timeline] --> E
    end
    subgraph D[Disposable Docker network]
        API1[API 1] --> DB[(PostgreSQL and PostGIS)]
        API2[API 2] --> DB
        W[Dispatch worker] --> DB
    end
    H -->|HTTP on loopback| API1 & API2
    API1 & API2 -->|SSE| T
    V -->|SQL after actors stop| DB
```

The code is in [apps/api/scripts/simulator](../apps/api/scripts/simulator). The production image excludes `apps/api/scripts`, so neither the API nor the worker can depend on it. It adds no package.

| Module           | Responsibility                                                 |
| ---------------- | -------------------------------------------------------------- |
| `config.ts`      | Profiles, options, validation and the reproduction command     |
| `scenario.ts`    | Seeded geography, demand, arrivals and preparation             |
| `safety.ts`      | Target, redirect, database identity and cleanup rules          |
| `stack.ts`       | Disposable containers, log reading and restarts                |
| `clock.ts`       | One shared timer queue, cancellation and the concurrency limit |
| `client.ts`      | HTTP requests, outcome classification and retries              |
| `orders.ts`      | Customer checkout, signed payment and restaurant transitions   |
| `rider.ts`       | GPS, offers, acceptance, route guidance, pickup and delivery   |
| `movement.ts`    | Legal stop choice, pickup fairness and interpolated travel     |
| `faults.ts`      | Deliberate failures and their database evidence                |
| `lifecycle.ts`   | Stage durations and order states at one instant                |
| `diagnostics.ts` | Event loop, connection and slow request evidence               |
| `replay.ts`      | Export and validation of a recording for the web client        |
| `tracking.ts`    | SSE streams, reconnects and propagation latency                |
| `support.ts`     | Offline support questions and allowance probe                  |
| `verify.ts`      | SQL reconciliation and the correctness verdict                 |
| `metrics.ts`     | Counters and bounded samples                                   |
| `report.ts`      | Timeline, redaction, exit codes and files                      |
| `run.ts`         | Run lifecycle                                                  |

It reuses the existing [reconciliation query](../apps/api/scripts/reconcile.ts), payment signer, SSE frame parser, distance function, ETA movement constants, demo account seeding and provider fixtures. The earlier benchmarks keep their own harness, so their recorded results stay reproducible.

## Safety boundaries

- **No target option exists.** The simulator only talks to containers it started. Every request URL must still be a literal loopback address with an explicit port. The production address is refused by name as well.
- **Redirects are never followed.** The API issues none, so any redirect stops the run.
- **Docker must be local.** A remote Docker context or a `DOCKER_HOST` setting is refused.
- **Direct writes need proof.** The database name contains the run ID, and the creating process stores a marker as the database comment. Both must match before a fixture write.
- **Cleanup is scoped.** A container is removed only if both its name and its label carry the same run ID. No other database, volume or container is touched.
- **Credentials are generated per run.** They reach containers through environment variables and never through arguments, logs or reports. The simulator does not read `.env`. Reports are also scanned for tokens and run secrets, and a match fails the run.
- **No model provider is called.** Support uses local rules and an in-process fixture.

If a run is killed before it can clean up, use the run ID from its first line:

```powershell
pnpm simulator --cleanup <run-id>
```

`--keep` leaves a finished stack running and prints the same command. Ctrl+C stops new work, closes the streams, checks invariants, writes an incomplete report and removes the containers.

## Profiles

| Profile        | Riders | Restaurants | Customers and orders | Layout      | Arrivals                  | Purpose                           |
| -------------- | -----: | ----------: | -------------------: | ----------- | ------------------------- | --------------------------------- |
| `smoke`        |      5 |           2 |                   10 | `compact`   | 5 s                       | Fast end-to-end check             |
| `development`  |     20 |           5 |                   60 | `city`      | 30 s                      | Concurrency and metrics           |
| `competition`  |    100 |          10 |                  300 | `city`      | 120 s                     | Evaluator workload                |
| `g2`           |    100 |          10 |                  200 | `city`      | 60 s                      | Requirement G2                    |
| `throughput`   |    100 |          10 |                  300 | `compact`   | 60 s                      | Complete lifecycles at 10x travel |
| `recovery`     |     10 |           4 |                   60 | `compact`   | 60 s                      | Deliberate faults                 |
| `concentrated` |    100 |          10 |                  300 | `contended` | Hot zone in 8 of 40 s     | Surge decisions for shared riders |
| `mixed`        |    100 |          10 |                  300 | `mixed`     | 60 s, READY in 15 s waves | Compatible and opposing batches   |

Phase 11A ran `competition` with a 60 second window. Add `--arrival-seconds 60` to repeat it.

Every profile uses capacity two, two API containers and one worker. Movement, service times, GPS cadence and polling are the same in every feature configuration. Two profiles change movement: `throughput` rides at 10x, and in `g2` riders without work patrol near home. Counts, layout, arrival and preparation patterns can be overridden. Invalid or unreasonable values are refused before Docker starts.

### Geography and seeds

The centre is a public city point, 23.0225, 72.5714. Every location is synthetic. Offsets are in metres, with longitude corrected for latitude.

- `compact` puts everything within a few hundred metres.
- `city` has four zones on a 1.5 km ring. Neighbouring zones are 2.1 km apart, so the 3 km search radius lets riders serve several.
- `sparse` is the same city with riders living in only two zones.
- `contended` puts a hot zone 3.3 km from a quiet one. Most riders wait between them and can reach both.
- `mixed` sends half the orders of each restaurant along one corridor and the rest in opposite directions.

For limited capacity, lower `--riders` or `--capacity`.

A seed fixes locations, prices, arrivals, preparation times and special orders. Separate random streams keep demand unchanged when only the fleet or the cancellations change, which makes comparisons fair. The seed does not fix the order in which concurrent requests reach the server. Two runs therefore start identically and may assign different riders.

Evaluator provisioning places restaurants at random and accepts no coordinates. The simulator moves them to their seeded positions with one SQL statement before the first order. That statement and the admin account are the only direct writes to application tables.

## Actors

Actors are created by one `POST /api/eval/actors` call. The run fails if any count, ID or token is missing. All of them share one source address, which is how an evaluator would appear.

```mermaid
sequenceDiagram
    actor C as Customer
    participant A as API
    actor S as Restaurant
    participant W as Worker
    actor R as Rider
    R->>A: GPS every 5 s
    C->>A: Create order with an idempotency key
    C->>A: Open tracking stream
    C->>A: Signed payment webhook
    S->>A: Read order, ACCEPTED, then READY after cooking
    W->>W: Reserve the nearest eligible slot
    R->>A: Poll offers, report GPS, accept
    loop Until no work remains
        R->>A: Read route guidance
        R->>R: Travel to one legal stop
        R->>A: GPS, then PICKED_UP or DELIVERED
    end
    A-->>C: Status, location, ETA, completed
```

- **Customers** create the order, open a stream, pay, and read their own order. The payment step stands in for the provider and signs the exact bytes it sends. `--replays` repeats some checkouts, payments and acceptances on purpose. The repeat must return the same order, a recognized replay or the same assignment.
- **Restaurants** have no listing endpoint in the contract, so they work from known order IDs. Each reads the order with its own token before accepting it. Cooking times are assumptions of the scenario and say nothing about real kitchens.
- **Riders** report GPS, poll offers every two seconds while they have a free slot, and accept what they see. They learn about lost work only from the API. An idle rider returns to its starting area. With `--patrol-meters`, set to 200 by `g2`, it keeps cruising between seeded points within that distance of home until it accepts an offer. Patrol distance is reported apart from delivery travel.
- **Cancellations** rotate between the customer after payment, the restaurant after acceptance and an admin after READY. Each must request a refund review.

Requests share a limit of 32 in flight. All waiting uses one timer queue. A request that times out, loses its connection or gets a 5xx or 429 is retried up to three times, and a 429 waits for `Retry-After`. These are still counted, and any of them fails a healthy run.

## Movement and clocks

Confirmed batches follow the stops from `GET /api/riders/:id/route`, read again after each stop and each new assignment. Independent work goes to the nearest legal stop, which already allows shared pickups and early deliveries. A pickup always precedes its delivery. New work interrupts a ride, and the rider plans again from its current position.

### Pickup fairness

Nearest-stop riding alone can starve an order. Each time a rider finishes something, a newer order with a closer kitchen can go first. This caused the 694 second pickup wait in Phase 11A.

The rule has one limit, `--overdue-seconds`, of 600 modelled seconds since acceptance. That is 150 real seconds at 4x. A rider may collect a newer order first only if every older order would still be inside the limit when that collection ends.

- Food on board can always be delivered, so a waiting kitchen never delays a customer whose meal is already moving.
- Confirmed batch guidance is followed unchanged.
- The rule does not know which features are on. Both configurations ride the same way.
- `--overdue-seconds 0` restores the Phase 11A behaviour for comparison.

Past the limit, no newer collection can start before the older one. The rider may still finish a ride already under way and deliver what is on board. This bounds how many stops can come first. It does not bound the pickup time, because the remaining rides can be long. Dispatch policy in the application is unchanged.

A ride covers the straight-line distance at 5 m/s with a 1.35 detour factor. Pickup takes 45 seconds and handoff 30. These are the constants of the [ETA model](ETA.md).

| Clock     | Used for                                                       | Accelerated |
| --------- | -------------------------------------------------------------- | ----------- |
| Modelled  | Travel, service and cooking durations                          | 4 times     |
| Monotonic | HTTP and SSE latency, order arrivals, GPS cadence and polling  | No          |
| Database  | Offer deadlines, GPS freshness, rate limits and dispatch waits | No          |

At four times speed a rider covers about 15 m/s in a straight line. That stays below the 18 m/s at which the API discards a movement sample. Raise `--time-scale` above 4 only when speed estimates do not matter. Server ETA values keep real seconds and therefore overstate an accelerated trip. Simulated metres are not road distance, and real travel time is not measured.

## Open-loop demand and the checkpoint

Orders start on a fixed schedule. A slow order never delays the next one. The report gives the scheduling lag, which is the difference between the planned and the actual checkout request.

At 120 seconds after the first arrival, the run records client counters and runs every invariant check on the live database. After the run, stored history gives the exact state at that instant: created, paid, READY, offered, assigned, picked up and delivered orders, backlog and occupied slots. The workload then continues until every order ends. `--checkpoint-seconds` moves or disables this.

Submitted orders and delivered orders are always reported separately.

## Deliberate faults

The `recovery` profile combines four faults in one run. Each has its own evidence in PostgreSQL, and a failed check fails the run.

| Fault          | What happens                                                                          | What must hold                                                                                                                                |
| -------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker outage  | The worker stops until at least five READY orders wait                                | No offer during the outage. Every waiting order is offered and delivered once afterwards                                                      |
| Ignored offers | Three offers are never accepted                                                       | Each expires after the real 30 seconds. An untried eligible rider comes next, or the same rider after its cooldown if nobody else is eligible |
| Silent phone   | A rider with two accepted orders stops reporting for over 60 seconds with a slot free | No new offer while stale. Accepted work is kept. Offers return after a fresh report                                                           |
| API restart    | One of two APIs restarts while customers are connected                                | Streams resume from their cursor with no lifecycle event lost                                                                                 |

Transport errors and stream disconnects are accepted only if they occur between the start of the API restart and 12 seconds after it. Nothing is accepted in the other profiles.

## Tracking

Each order has one customer stream. The collector keeps only counters and a few identifiers per stream. It counts a lifecycle event once per sequence number and never counts heartbeats. A dropped stream reconnects with `Last-Event-ID`, up to ten times.

At the terminal event, the collector compares the final sequence with the events received. A gap, a missing terminal event, an unexpected disconnect or a frame for another order fails the run. Position latency pairs a GPS request with the frame that carries its receipt time. The position replayed at assignment is excluded because it is older.

## Support

`--support` samples up to twelve orders. Half ask the production image, which has no provider and answers from local rules. The other half ask the same application code in the simulator process, where the provider is a fixture. The checks cover ownership, missing authentication, provider failure, consistency with confirmed order state, and one deliberate burst when rate limits are on. These answers are not hosted AI output. The earlier [hosted verification](SUPPORT.md#hosted-verification) is separate evidence.

## Metrics

| Group     | Definition                                                                                           |
| --------- | ---------------------------------------------------------------------------------------------------- |
| HTTP      | Start of one attempt to its parsed response. Time spent waiting for a concurrency slot is excluded   |
| Stages    | READY to offer, offer to acceptance, acceptance to pickup, pickup to delivery, all from PostgreSQL   |
| Capacity  | Part of the READY to offer wait during which every slot of the fleet was taken. A lower bound        |
| Fairness  | Independent stop choices, those changed by age, and the five longest pickup waits                    |
| Fleet     | Riders that reported, moved, only patrolled or stayed idle, and the distance of the least active one |
| Tracking  | Request start to decoded frame on one monotonic clock                                                |
| Batches   | Confirmed routes and completed shared deliveries from PostgreSQL                                     |
| Surge     | Reordered offers from worker logs, and zone levels from the admin endpoint                           |
| Limits    | Allowed and rejected totals from API log summaries, separated from deliberate probes                 |
| Resources | Docker samples every ten seconds and session samples every two. Short peaks can be missed            |
| Outliers  | Requests over 500 ms with the duration that the API logged, event loop stalls and slow connections   |

Percentiles use the nearest rank. Each series keeps at most 10,000 observations through uniform sampling and reports the exact count. Intentional duplicates are included in latency and excluded from errors.

## Independent reconciliation

A successful response shows what one caller was told. It cannot show that no rider was ever over capacity or that a payment settled once. After all actors stop, the simulator reads PostgreSQL directly.

- The shared query from Phase 5C covers payments, idempotency, legal transitions, duplicate assignments, slot overlaps and delivery evidence.
- Further checks cover capacity at the moment of every past reservation, route membership and overlap, amounts, settlement before acceptance and event order.
- The final state of each order must match what the actors were told.
- A finished run may leave no backlog, offer, occupied slot, active route or open dispatch request.

An interrupted run may leave work behind. It may not break an invariant. Any violation is listed first in the report and gives exit code 1.

## Reports

| File                  | Content                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------- |
| `run.json`            | Verdict, failures, revision, times, seed, flags, configuration, infrastructure and reproduction command |
| `metrics.json`        | All measurements with their definitions                                                                 |
| `reconciliation.json` | Counts, facts and every violation counter                                                               |
| `timeline.ndjson`     | Ordered events for replay                                                                               |
| `orders.ndjson`       | Every scheduled order with its planned, submitted and stage times in seconds                            |
| `report.md`           | Readable summary                                                                                        |

Each timeline line is one JSON object, schema version 1:

```json
{
  "t_ms": 41250,
  "type": "rider_moved",
  "source": "api",
  "rider": "R014",
  "point": { "lat": 23.0312, "lng": 72.5641 }
}
```

- `t_ms` counts wall-clock milliseconds from the run start. Lines are in time order.
- `type` is `actor_created`, `order_created`, `payment_confirmed`, `order_accepted`, `order_ready`, `offer_observed`, `assignment_accepted`, `route_confirmed`, `rider_moved`, `order_picked_up`, `order_delivered`, `order_cancelled`, `eta_observed`, `surge_snapshot`, `rate_limited`, `fault_injected` or `run_stopping`.
- `source` is `api` when a response confirmed the event and `simulator` for the tool's own actions. Nothing is filled in afterwards.
- Actors use aliases such as `O001`, `R014`, `S003` and `C120`. Restaurants, riders at the start, orders and movements carry a synthetic `point`.
- `eta_observed` repeats an estimate that a customer stream delivered, at most once per order every 15 seconds and at every change of stage.
- A file holds at most 20,000 events, of which 12,000 can be movements and 3,000 estimates. Past that, every actor's sampling rate is halved, so both stay covered until the end. `run.json` gives the number dropped, the sampling stride and the time of the last movement.

## Frontend replay

A replay is one JSON document made from a passed run. The web client can play it without a server.

```powershell
pnpm simulator:replay --run <run-id>              # Writes docs/replay/demo.json and schema.json
pnpm simulator:replay --check docs/replay/demo.json
```

The checked-in [demo](replay/demo.json) comes from a real run, and [schema.json](replay/schema.json) describes the format.

| Field      | Content                                                                                                        |
| ---------- | -------------------------------------------------------------------------------------------------------------- |
| `schema`   | Always `tomato-live-replay`, with `schema_version` 1 and `kind` `recorded_simulation`                          |
| `scenario` | Profile, layout, seed, features and rider capacity                                                             |
| `source`   | Run ID, Git revision, start time and reproduction command                                                      |
| `clock`    | Duration, travel time scale, GPS interval and movement stride. `t_ms` starts one second before the first order |
| `evidence` | Meaning of the `observed` and `simulated` labels                                                               |
| `bounds`   | Smallest box around every coordinate                                                                           |
| `actors`   | Restaurants with a point, riders with a start, customers with an alias only                                    |
| `orders`   | Customer, restaurant, destination and final outcome                                                            |
| `metrics`  | Safe totals and median waits                                                                                   |
| `events`   | Time-ordered events in the shape shown above, with `evidence` in place of `source`                             |

Rules for the client:

- Check `schema`, `schema_version` and `kind` first, and label the view as a recorded simulation. Live API responses have none of these fields.
- Positions are reports about five seconds apart. The client may interpolate between them for display. The file contains no interpolated position.
- An idle rider has no further events until it moves. Keep it at its last point.
- `route_confirmed` marks a confirmed batch and lists its stops. `surge_snapshot` carries waiting orders, free slots and zone levels.
- Estimates in `eta_observed` are real API output in real seconds, while travel runs at `travel_time_scale`.

The exporter refuses a run that failed. The validator checks required fields, version, time order, aliases, coordinates, one correct terminal state per order, matching riders and totals. It also refuses a file in which a rider with work stops reporting, and any token, credential field, connection string or database identifier. Error messages never repeat the value.

## Phase 11A results

These are the original measurements. [Competition results](COMPETITION_RESULTS.md) has the Phase 11B runs.

Measured on 25 December 2026 at `7f7ae6a` with a clean tree. The host ran Windows 11, Node 24.24.0 and Docker 29.6.2 with 12 CPUs and 8.1 GB. All 28 violation counters were zero in every run, and no containers were left behind.

| Run                     | Features | Orders | Delivered | Cancelled | Left | HTTP attempts | Lifecycle events | Unexpected 429 | Wall time |
| ----------------------- | -------- | ------ | --------- | --------- | ---- | ------------- | ---------------- | -------------- | --------- |
| 1. Smoke, seed 17       | Off      | 10     | 7         | 3         | 0    | 469           | 34 of 34         | 0              | 116 s     |
| 2. Smoke, seed 17       | On       | 10     | 7         | 3         | 0    | 484           | 34 of 34         | 0              | 122 s     |
| 3. Development, seed 23 | On       | 60     | 60        | 0         | 0    | 9,309         | 240 of 240       | 0              | 778 s     |
| 4. Competition, seed 17 | On       | 300    | 300       | 0         | 0    | 49,960        | 1,200 of 1,200   | 0              | 850 s     |

Runs 1 and 2 shared the host at the same time, so their latencies must not be compared. The three cancellations were requested. Runs 2, 3 and 4 each include four deliberate 429 responses.

### Competition run

One hundred riders, ten restaurants, 300 customers, capacity two, two APIs and one worker.

- All 300 orders were created over 60 seconds. The first 200 slots were filled within 75 seconds, and the last assignment followed at 221 seconds. These times start at the first order.
- **Deliveries did not finish within 120 seconds.** At that point 208 orders were assigned and nine delivered. The last delivery came at 828 seconds. Riders covered 602 km of delivery travel at a modelled 4x speed, so travel sets the finish time rather than the API.
- An order took 201 seconds from assignment to delivery at the median, 543 at p95 and 757 at most. The tail comes from the nearest-stop rule. A rider with two accepted orders may take a newer one whose stop is closer. One order waited 694 seconds for pickup this way.
- All 300 customer streams reached a terminal event.
- Eleven batches formed and completed, with a planned saving of 16.2 km. That figure compares the planned route with sequential trips. It is not a measured difference between two runs.
- Surge changed the order of two offers. This run does not show a surge benefit.
- No offer expired, because every rider accepts.

| Measurement                         | Count  | p50     | p95     | p99     | Max      |
| ----------------------------------- | ------ | ------- | ------- | ------- | -------- |
| Order creation                      | 315    | 9.3 ms  | 13.0 ms | 20.3 ms | 61.3 ms  |
| Signed payment callback             | 315    | 6.2 ms  | 9.2 ms  | 13.3 ms | 23.2 ms  |
| Offer acceptance                    | 315    | 10.6 ms | 16.1 ms | 21.1 ms | 37.8 ms  |
| Rider location                      | 17,561 | 6.4 ms  | 14.1 ms | 37.8 ms | 1,654 ms |
| Rider offer poll                    | 28,446 | 5.9 ms  | 15.7 ms | 25.9 ms | 1,566 ms |
| Location request to customer frame  | 15,594 | 35.0 ms | 38.0 ms | 41.3 ms | 268 ms   |
| Lifecycle request to customer frame | 1,200  | 35.5 ms | 40.6 ms | 47.1 ms | 93.9 ms  |
| READY to first offer                | 300    | 0.2 s   | 111.5 s | 131.4 s | 146.6 s  |
| READY to accepted assignment        | 300    | 1.7 s   | 112.8 s | 132.2 s | 147.4 s  |

The long offer waits belong to the 100 orders beyond the 200 available slots. Riders poll every two seconds, which sets most of the 1.0 second median between offer and acceptance. A few location and poll requests took over 1.5 seconds. Their cause was not investigated.

Sampled peaks were 183 MiB for an API, 152 MiB for the worker, 306 MiB for PostgreSQL and 26 database sessions. PostgreSQL ran 239,803 statements in 27.1 seconds of execution time.

### What else was observed

- The smoke profile is too small to form a batch or change surge order. It verifies the flags without errors and nothing more. The development run formed one batch.
- The first smoke attempt used a 60-second limit and delivered none of ten orders. It exited 1 and reported the backlog as designed. The compact layout was then tightened.
- The timeline fix was followed at `d6324d3` by another all-features smoke, which passed. Reduced `concentrated` (10 riders, 30 orders) and `mixed` (12 riders, 32 orders) runs first exited 1 at a 540-second limit with two and four orders still travelling. With a 1,200-second limit both delivered every order with zero violations and formed 13 and four batches. These runs shared the host and check function only. Neither profile has run at its full size.
- A unit test found that no restaurant received both compatible and opposing orders in the mixed layout. The generator was corrected.
- The competition timeline dropped 5,561 of 17,561 movements. At `7f7ae6a` it kept the earliest ones, so its movement ends at `t_ms` 565,380 while deliveries continue to 841,012. The writer now thins samples evenly per rider and sorts by time. Other measurements are unaffected. The competition run was not repeated for this.
- Local rules answered "What is the estimated delivery time?" and "Has a rider been assigned?" with intent `UNKNOWN`. The status and ETA facts were still present. Backend wording was out of scope.

## Known limitations

- Travel uses straight lines at a fixed speed. Roads, traffic and rider choice are not modelled.
- The simulator, both APIs, the worker and PostgreSQL share one computer. Latency includes that contention and does not predict the 2 GB production instance.
- Riders accept every offer except in the `recovery` profile.
- Peak resource figures are samples.
- Worker log evidence of a reordered offer can include lock contention, as described in the [surge design](SURGE.md#operations-and-api).

## Fair comparisons

Hold everything but the flag constant: same image, seed, counts, movement, polling and host, run one at a time in alternating order. Compare fixed cohorts and report every trial.
