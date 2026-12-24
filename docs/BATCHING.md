# Two-order route batching

A capacity-two rider can hold two reservations or two independent assignments. A confirmed batch means both assignments are active and a shared-custody route passed the distance and customer-delay checks. The route is guidance. Pickup and delivery still follow each order’s own state machine.

## Where the decision happens

```mermaid
flowchart TD
    A[Paid READY order] --> B[Worker claims due order and ranks eligible riders]
    B --> C[Reserve nearest eligible slot for 30 seconds]
    C --> D[Preview against existing accepted work]
    C --> E[Acceptance locks order and rider profile]
    E --> F[Check deadline, GPS and assignment state]
    F --> G{Exactly two active assignments and batching enabled?}
    G -->|Yes| H[Evaluate legal remaining sequences]
    H -->|Compatible| I[Commit assignment and route together]
    H -->|Rejected| J[Commit independent assignment]
    G -->|No| J
    I --> K[Reconcile pickups and retire route at first terminal stop]
```

The [worker](../apps/api/src/dispatch/process.ts) retains the queue, radius, rotation, cooldown and nearest eligible ranking. Once the reservation succeeds, it evaluates only that rider. This preview produces a structured log and never delays work to collect another order. Two pending offers can coexist. Whichever is accepted first becomes A, and the second becomes B. [Acceptance](../apps/api/src/dispatch/accept.ts) rechecks the offer and closes its request before planning on a fresh snapshot in the same transaction. A stale preview can become a rejection without losing the assignment. A database failure rolls back conversion, closure and route together.

## Geography and cost

The [planner](../apps/api/src/batching/planner.ts) takes a fresh rider fix and immutable pickup and delivery snapshots. For each leg it uses the haversine central angle times a mean radius of 6,371,008.8 m. The result is a spherical estimate. Dispatch still uses PostGIS spheroidal distance for ranking. The travel model shares [ETA constants](../apps/api/src/eta/config.ts) and uses 1.35 × metres ÷ 5 m/s. Each outstanding pickup adds 45 s and each handoff adds 30 s. Customer time ends at that customer’s handoff.

The individual baseline is the direct remaining trip from the same rider point through that order’s outstanding stops. Customer delay is the proposed delivery time minus this direct time. The rider baseline is the shorter of the two complete sequential trips, including the leg between deliveries and the next pickup. Savings equal that baseline minus combined distance. Incremental travel for adding B equals combined distance minus A’s remaining direct distance.

When A is onboard, remove PA and deduplicate. The only remaining sequences are DA PB DB, PB DA DB and PB DB DA. The first defines the sequential baseline. The others carry both orders at once. Completed service is excluded. Two onboard orders have only two possible delivery orders. For two uncollected orders there are six permutations with precedence. In general the count is (2n)! / 2ⁿ, so the implementation limits planning to two orders and at most 24 route legs plus direct comparisons. There is no external routing call.

## Provisional policy

| Environment variable   | Default | Accepted range | Rationale                                                 |
| ---------------------- | ------: | -------------: | --------------------------------------------------------- |
| BATCHING_ENABLED       |   false |   true / false | Explicit opt-in for API and worker                        |
| BATCH_PICKUP_METERS    |    1000 |         1–3000 | Bound the pickup spread, using rider to B if A is onboard |
| BATCH_EXISTING_SECONDS |     180 |          1–300 | Protect the earlier commitment                            |
| BATCH_NEW_SECONDS      |     240 |          1–600 | Limit the new customer’s additional wait                  |
| BATCH_DETOUR_PERCENT   |      30 |          1–100 | Scale protection to the direct trip                       |
| BATCH_SAVING_METERS    |     100 |         1–3000 | Require a meaningful reduction over sequential travel     |

A shared route must collect both before either delivery. The allowed delay is the smaller of the absolute limit and the percentage of max(300 s, direct time). The five-minute floor permits a 45 s collection and 30 s handoff on short trips and handles zero travel. With the defaults it gives a 90 s relative allowance. An onboard order or one waiting at least 480 s since READY gets a further cap of half the existing limit. Equality passes. Values are engineering assumptions pending evaluator feedback and calibration.

Among feasible routes minimize the worst customer delay, then summed delay, then distance. For a fixed A, minimizing distance also minimizes incremental travel. The enumeration order breaks exact ties. Rejected sequences retain reason codes. Preview and confirmation logs include only decision, estimated saving and delays or rejection reasons. Route revisions and dissolution log their outcomes after commit. GPS writes do not touch routes.

## Worked HTTP example

The disposable Docker run used latitude 0 throughout. Rider longitude was −0.001, both pickups were at 0, A’s destination was 0.009 and B’s was 0.010. B’s offer arrived first and was accepted second. Direct estimates were 375.23 s and 405.25 s. A’s delay cap was about 112.57 s. P means pickup and D means delivery.

| Sequence    | Distance (m) | Total (s) | A delay (s) | B delay (s) | Result                      |
| ----------- | -----------: | --------: | ----------: | ----------: | --------------------------- |
| PA DA PB DB |      3224.66 |   1020.66 |           0 |      615.41 | Shorter sequential baseline |
| PA PB DA DB |      1223.15 |    480.25 |          45 |          75 | Selected                    |
| PA PB DB DA |      1334.34 |    510.27 |      135.05 |          45 | A exceeds cap               |
| PB DB PA DA |      3335.85 |   1050.68 |      675.45 |           0 | Sequential                  |
| PB PA DB DA |      1334.34 |    510.27 |      135.05 |          45 | A exceeds cap               |
| PB PA DA DB |      1223.15 |    480.25 |          45 |          75 | Tied, later enumeration     |

The shared route adds 111.20 m to A’s direct trip and saves 2,001.51 m against the shorter sequential alternative. Both collections still take service time. The [owner endpoint](API_CONTRACT.md#rider-route) reports 1,223 m and 481 s after rounding. These are synthetic geographical estimates. Traffic, road access, waiting at a restaurant and rider deviations can change actual times.

## Persistence and concurrency

Migration [0010](../apps/api/src/db/0010-batching.ts) adds one row per confirmed pair. A and B are distinct order references. The ordered labels encode remaining stops without copying coordinates. The initial decision retains thresholds, costs, delays and the selected sequence. Current estimates and the version change on pickup. Terminal rows retain the decision, members and timestamps with cleared stops and zero remaining cost. Order events preserve actual execution history. Existing assignments receive no invented route.

The database enforces valid references, a single ACTIVE row per rider, legal remaining labels, finite nonnegative costs and positive versions. Existing live offer keys protect one occupant per order and one per rider slot. The transaction ensures both members are active for that rider and match their lifecycle. Together these rules prevent an order from joining two active routes through the application. Arbitrary SQL could bypass the membership check. The [release helper](../ops/release) grants SELECT, INSERT and UPDATE on the new table.

Acceptance locks the target order, request, rider profile, account, location and offer in order. Lifecycle writers lock their own order and the accepted rider profile before changing custody. Acceptance, rider transitions and admin cancellation use FOR NO KEY UPDATE so a route’s implicit foreign-key KEY SHARE can coexist with a partner’s order lock. No writer requests a second order for update while holding a profile. A fresh READ COMMITTED statement sees committed partner work after waiting and the caller’s own writes. [PostgreSQL row locks](https://www.postgresql.org/docs/17/explicit-locking.html) and [statement snapshots](https://www.postgresql.org/docs/17/transaction-iso.html) explain this distinction.

- Simultaneous acceptances serialize on the profile. The second sees the first. A retry of an active offer returns before planning.
- Pickup, cancellation or delivery either commits before formation or reconciles the newly created route under the same profile. A pending cancellation or expiry only touches its own order and reservation.
- Workers keep SKIP LOCKED claims and the existing profile lock. Competing reservations recheck capacity after waiting. A full rider retains queued work and the live slot index guards the final slot.
- The acceptance clock still follows the last offer lock. GPS must be younger than 60 s and acceptance strictly earlier than expiry. A missing or stale planning fix prevents formation. No retry loop or external operation runs inside a transaction.

A legal out-of-order pickup removes the completed stop and recomputes remaining guidance from fresh GPS or the just-completed pickup when GPS is unavailable. It chooses the shortest remaining shared sequence. Original limits describe formation only. Delivery or cancellation retires the batch immediately. The other assignment continues independently. A third acceptance supersedes the route and retains all legitimate slots. Capacity above two is fully usable. Disabling formation still allows existing plans to advance and close. After restart, the API reads the stored plan and live assignments in one snapshot. Phase 8B uses the [customer-specific remaining prefix](ETA.md#confirmed-shared-deliveries) and [transactional cross-order wakes](TRACKING.md#shared-route-changes). See the [matched comparisons](BATCHING_BENCHMARK.md) for executed travel and tracking evidence.

## Reproduction and measurements

Use pinned Node 24.24.0 and pnpm 10.34.10 with local Docker. Run these commands sequentially.

```powershell
pnpm check
pnpm test:integration
docker build -t tomato-live-api:phase8a .
pnpm batching:smoke
pnpm dispatch:bench --batching
```

The smoke creates disposable resources, uses two production APIs with a standalone worker and writes a unique local summary under .tools. It fixes store coordinates before checkout and sends signed payments and real HTTP transitions. The first two attempts timed out probing the original host ports after restart. Refreshing the port mappings restored recovery. A later run showed that two worker lanes can issue offers in a different order from READY. The harness now waits for the first offer before sending the second READY. The rebuilt image passed with 93 successful HTTP operations, identical route recovery at version 1, six deliveries, two cancellations, eight payments, zero occupied slots and zero active routes. History retained DELIVERED version 4 and CANCELLED version 2. The opposite-direction pair remained independent and a capacity-one rider held one offer with another queued.

After 1,000 warmups, 50,000 plans averaged 27.38 µs on the local Windows host during the final run. An earlier build averaged 12.45 µs. EXPLAIN ANALYZE with 20,000 synthetic historical rows and one active route used dispatch_live_slot for workload and guidance, plus rider_routes_active for guidance. Final execution times were 0.384 and 0.186 ms. The small live fixture and warm cache limit generalization. The worker adds one workload statement on enabled successful reservations. Acceptance adds one workload read for eligible profiles and one insert on confirmation. Pickup checks the active route and adds one workload read and one update when batched. Terminal changes issue one targeted update. Guidance uses one statement after authentication. No new pool or worker is needed.

The existing dispatch burst with batching enabled filled 200 slots across 100 riders in 1.895 s. The remaining 100 orders were queued. All 200 offers belonged to distinct orders with zero capacity violations and zero logged errors. READY-to-offer p50, p95 and p99 were 966, 1,795 and 1,872 ms. The candidate query used the position GiST and live slot index in 4.549 ms. The earlier Phase 5C run took 1.505 s. This run was 390 ms slower, about 26%. The two runs used different builds and host conditions. The burst exercises pending reservations without acceptance, so it measures the added workload read under contention and cannot isolate the planner’s cost.
