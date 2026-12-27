# Phase 5C reliability audit

Local review of `178db65` and migrations 0001–0007 on 22 December 2026. The only production change is HTTP shutdown. No route, schema, pool, timeout or dispatch policy changed.

Phase 6A adds one separate listener session per active tracking API. Its gateway allows one in-flight state query per API through the existing pool. The benchmark samples active and total sessions during sustained movement. See [tracking recovery and measured resource use](TRACKING.md).

## Reproduce

Use Node 24.24.0, pnpm 10.34.10 and local Docker with Linux containers. Run separately to limit resource contention.

```sh
corepack pnpm check
corepack pnpm test:integration
docker build -t tomato-live-api:smoke .
corepack pnpm payment:smoke
corepack pnpm reliability recovery
corepack pnpm reliability 51
corepack pnpm reliability 73
corepack pnpm reuse:bench
```

The long runs stay outside CI. [The harness](../apps/api/scripts/bench-stack.ts) generates a network, database, anonymous volume, credentials and loopback mappings per run. It rejects remote Docker endpoints and accepts no target database URL. Only its own named containers are removed. Each reliability or reuse run creates `.tools/phase5c-<epoch-ms>-<uuid>/summary.json` exclusively. Failures set a nonzero exit. Database reconciliation runs even after an interrupted scenario when PostgreSQL is available.

## Transaction paths

Current writers use READ COMMITTED. Plain MVCC reads take no tuple lock. Table locks for reads, row locking and writes (ACCESS SHARE, ROW SHARE and ROW EXCLUSIVE) are mutually compatible here. Unique index checks can wait for another transaction. Foreign key checks normally acquire KEY SHARE on referenced keys.

| Path                     | Ordering and revalidation                                                                                                                                                                                                                                                                                |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity, location       | Authentication reads the active actor before the handler. A ping upserts one location and compares observation keys against the current row after conflict waits. Insert checks the profile FK. The account check is admission-time except for matching and acceptance.                                  |
| Creation, replay         | Insert scoped key with actor FK. A loser reads the digest in a fresh statement, then immutable facts and items, reconstructing the initial response. Winner reads locations and restaurant activity, inserts order with profile FKs, items and initial event. Deferred key-to-order FK checks at commit. |
| Settlement               | Lock order FOR UPDATE, check event ID, insert receipt, update payment and possible refund review. Different orders racing on an event never request each other's order locks.                                                                                                                            |
| Restaurant, cancellation | Lock order, evaluate actor and payment, update order, append event (order and actor FKs). READY inserts a request referencing that event. Customer can cancel PLACED, restaurant through ACCEPTED, admin through READY with reason. Only READY cancellation then updates request and live offer.         |
| Claim, expiry            | Due scan locks one order FOR UPDATE SKIP LOCKED. Fresh statement locks and rechecks request. Expire only the pending row and commit release before rematching. An early wake repairs scheduling.                                                                                                         |
| Reserve                  | From that order and request, rank unlocked candidates, lock one profile FOR NO KEY UPDATE, lock account and location together FOR SHARE, then recheck activity, position, receipt and free slot in a fresh statement. Insert checks request and profile FKs, then schedule expiry.                       |
| Accept                   | Recipient-scoped hint, order then request FOR UPDATE, profile then actor then location FOR SHARE, exact offer FOR UPDATE. Sample database time after waits. Convert in place and close matching atomically. Active retries acknowledge the same row.                                                     |
| Rate limit admission     | Optional. One autocommitted upsert on a single `rate_limits` row before the handler. It holds no other lock and finishes before any path above starts. Cleanup skips locked rows and rechecks expiry.                                                                                                    |
| Read, pickup, delivery   | Order and active rider share one SELECT snapshot. The second query reads immutable items. Rider writes lock order then exact active offer, update lifecycle and append event. Delivery resolves that row. No request or profile lock follows.                                                            |

No circular dependency found among these paths. The convention is a compatible partial order. Release skips the profile and never waits back up the chain. Profile NO KEY UPDATE permits FK KEY SHARE. Concurrent edits to capacity cascade through live references and must respect slot bounds. Arbitrary maintenance transactions are outside this review.

A busy rider can serialize different orders. Each pool has ten connections, two seconds for acquisition and per server statement, three seconds client query timeout. Independent waits can add up. An overlong wait can abort a transaction, and HTTP callers can see a failure. No remote calls or sleeps occur inside business transactions. Avoid assuming every in-flight operation is revoked immediately when an account is disabled.

## Invariant matrix

| Requirement                         | PostgreSQL                                                                                                             | Transaction or evidence                                                                                                     |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 1–5. Occupancy                      | Partial unique order and rider-slot indexes, bounded positive slot, composite capacity FK, state and resolution checks | Pending and accepted occupy until actual release. A passed deadline alone does not free a slot.                             |
| 6–7, 11. Assignment                 | Rider FK, acceptance window and chronology checks                                                                      | Exact owner, original slot and deadline preserved by in-place conversion. Only the writer checks real decision time.        |
| 8–9, 16–17. Eligibility and release | Request FK, one live order                                                                                             | Paid READY and open queue checked under locks. Terminal changes release by old order and state. Acceptance closes matching. |
| 10, 14–15. History                  | Unique order sequence, initial shape, distinct adjacent labels, request FK to event                                    | Policy enforces allowed edges, sequence continuity, READY evidence and exactly one delivery with its completion.            |
| 12–13. Settlement and checkout      | Unique event and order receipt, scoped key PK, unique deferred order reference                                         | Digest, amount, owner and replay semantics checked by writers.                                                              |
| 18. Paid cancellation               | Refund flag implies cancellation                                                                                       | Either ordering with settlement retains the receipt and sets the flag. No refund is issued.                                 |

CHECK permits UNKNOWN. Non-null state with explicit `IS NOT NULL` tests forces live capacity and requires acceptance evidence for ACCEPTED and COMPLETED. PENDING and EXPIRED forbid it. CANCELLED permits either, retaining the actual prior decision. Resolution is mandatory only after release. Direct invalid writes failed. Historical immutability, exact cross-table correspondence and eventual service are not general database constraints. Tests observe these properties and cannot enforce them against arbitrary SQL.

## Faults, races and scheduling

- **Medium severity, confirmed.** A keep-alive response finishing after SIGTERM left the process waiting more than 60 seconds despite committed READY. A real socket regression failed before the change. During drain, [the API](../apps/api/src/app.ts) now sweeps idle connections after responses finish. The same locked READY request succeeded and the process exited zero.
- Independent pools forced at least four waiters on one final slot. One won and eleven requests remained recoverable. Covered movement, disabled and stale candidates, both deadline orderings, concurrent acceptance and cancellation with a worker, pickup versus cancellation, snapshot reads, repeated delivery and stale calls after both slots were reused. Existing fault injection covers reservation, conversion, queue closure, pickup, cancellation and delivery rollback.
- [Recovery](../apps/api/scripts/recovery.ts) terminated an idle API backend and killed a standalone worker while blocked on the profile after its claim. PostgreSQL released the request without a reservation. A replacement created one offer. Three graceful stops left zero sessions from that worker. A final API restart retained delivery. The separate HTTP smoke covers a database outage, actual expiry and accepted retry past deadline.
- Due time precedes creation time and ID. A due older retry beats later arrivals unless locked. No-match waits start at 0.5 and 1 second then jitter within 1.5–2 seconds. Contention retries after 100 ms. Repeated expiries prefer untried riders, including a new arrival. Tests reached candidate 101 behind 100 full riders. No-radius-match work remains queued. Persistent SQL faults, overload, lock skipping and absent supply can delay progress indefinitely. A disconnected accepted rider retains custody.

Phase 9 adds a separate expiry claim ahead of pressure ranking. The same order and request locks guard both paths. The [surge review](SURGE.md#recovery-and-consistency) covers stale observations, refresh errors, locked candidates, multiple workers and the 30-second overtaking bound. The original due-time description above applies to baseline scheduling.

Phase 10 adds optional [shared request limits](RATE_LIMITING.md). A rejected request changes no business state and reserves no idempotency key. When the allowance cannot be checked, login, provisioning and support return 503 and other routes continue under their own constraints. Tests cover store loss and recovery, API restart, stream reconnection, and cleanup racing with admission.

Phase 11B adds a [recovery workload](SIMULATOR.md#deliberate-faults) with four faults during live deliveries: ignored offers, a silent phone, an API restart with open customer streams and a worker outage with READY orders waiting. The [results](COMPETITION_RESULTS.md#faults) include one failed run and the reason. Database outages remain covered by the recovery run above.

## Mixed HTTP evidence

Two production APIs with two worker lanes each, PostGIS 3.7 on PostgreSQL 17, 100 online capacity-two riders, ten restaurants and 300 customers. Two separated clusters share demand unevenly (235/65 orders, 70/30 riders). The seed shuffles scenario choices and selects silent riders. Generated IDs, evaluator locations, jitter and interleavings vary. The timer includes provisioning through completion after startup. The 110-second scenario window allows real expiry and offline recovery.

| Seed | Time (s) | Pings | Offers by process | Peak sampled sessions / lock waiters |
| ---: | -------: | ----: | ----------------: | -----------------------------------: |
|   51 |   63.392 |  1278 |         152 / 143 |                               20 / 1 |
|   73 |   66.777 |  1378 |         151 / 144 |                               20 / 0 |

Each run repeated 30 checkouts and 30 signed events, duplicated 27 accepts, delayed 23 and observed two silent riders offline before resuming five-second pings. Each returned exactly 30 expected payment conflicts and 30 intended policy rejections. No unexpected HTTP, transport or infrastructure failures. No deliberately undeliverable orders.

Both snapshots independently found 300 orders and distinct IDs, 300 receipts, 290 requests, 295 offers, five actual expiries, 280 deliveries with 280 completions, ten customer cancellations before restaurant acceptance and ten admin cancellations after assignment. All 20 cancellations required refund review. Zero pending, active, incomplete or violating rows. Worker RSS across the three recovery starts measured 78,760 / 78,660 / 78,600 KiB.

[Independent SQL](../apps/api/scripts/reconcile.ts) uses one read-only statement. It compares history against actor policy and current state, joins receipts, keys, requests and assignments and checks overdue work with two seconds of grace. Per physical slot it compares creation against the maximum prior resolution, treating open ends as infinity. Half-open intervals permit equality. A negative control moved one handoff back one microsecond and detected overlap with zero final occupants. Timestamps describe writes, not commit visibility. Clock jumps or rewritten history can distort inference. Fixed-capacity fixtures cannot reconstruct past capacity edits.

## Measurement limits

The [original measurements](DISPATCH.md#capacity-reuse-on-22-december-2026) remain separate. Phase 5C corrected a low-severity reporting defect. The physical slot cohort cannot identify the sole reason an order waited. The rerun took 32.051 s for 300 deliveries with no residual work. Nearest-rank p50/p95/p99 in milliseconds follow.

| Metric                        |   n |  p50 |   p95 |   p99 |
| ----------------------------- | --: | ---: | ----: | ----: |
| READY to first offer          | 300 | 1286 | 11457 | 12523 |
| First-use slots               | 200 |  942 |  1608 |  1780 |
| Reused slots                  | 100 | 8942 | 12382 | 13204 |
| Acceptance HTTP               | 300 |   63 |   136 |   170 |
| Delivery HTTP through release | 300 |   34 |    56 |    90 |
| Resolution to next use        | 100 |  349 |  1598 |  1929 |

The fixture deliberately held 200 slots until 100 misses and staged releases. READY-to-offer includes polling, queue wait and search. The separate `pnpm dispatch:bench` rerun filled 200 slots in 1.505 seconds with 100 explicitly queued. Continuous percentiles covered only those 200 offers (728 / 1435 / 1490 ms). One candidate plan took 2.150 ms. Across 57 samples, peaks were four sessions and two lock waiters. The two APIs and database sampled 79.02, 79.85 and 77.52 MiB respectively.

Neither sampled sessions nor [earlier CPU and memory snapshots](DEPLOYMENT.md#measured-resources) measure pool wait or sustained saturation. No isolated throughput bottleneck justified tuning. These local runs establish neither production capacity nor failover, starvation freedom or long-term leak freedom.

**Open overload risk.** With seven simultaneous PostGIS suites, two runs returned HTTP 500s on shared payment replay and acceptance, one passed, and a fourth failed only acceptance. Temporary error categorization on that fourth run identified 25 pool acquisition timeouts. Payment's failure cause remains unconfirmed. Shared-payment wall time reached 2.102 s on a passing run versus 0.511 s in a focused run. A batch can span many separate waits.

The default runner now schedules two files at a time. All 171 tests passed in 51.73 seconds, including shared payment replay in 0.501 s. Each race still uses the same independent connections, 100 requests and assertions. Reproduce the higher host pressure with `corepack pnpm exec vitest run --project integration --maxWorkers=7`. **Update of 27 December 2026.** The cause of the acceptance failures is confirmed. With PostgreSQL held to 4–8% of one CPU, requests failed in 6 of 9 rounds. All 135 failures were pool acquisition timeouts, and the stored state was correct in every round. Each of 100 retries ran a complete locking transaction, so they queued for ten connections. Committed acceptances now answer before the lock queue. The same race went from about 530 ms to 160 ms on an idle laptop, and its longest pool wait from about 400 ms to 90 ms. No timeout, pool size or assertion changed. At 4–6% of one CPU, requests can still time out with a 500. The log now names this `POOL_ACQUIRE_TIMEOUT`.

Scheduling isolates unrelated databases on this host. It cannot prevent HTTP 500s under production pool saturation. Measure pool acquisition wait separately from SQL latency before sizing a deployment.
