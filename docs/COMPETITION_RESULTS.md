# Competition results

Measured on 26 and 27 December 2026 with the [competition simulator](SIMULATOR.md) in disposable local containers. Every actor, place and payment is synthetic. Production was not contacted.

All runs used 2 APIs, 1 worker, PostGIS, rider capacity 2, five-second GPS and every bonus feature. They ran one at a time from a clean tree on Windows 11, Node 24.24.0 and Docker 29.6.2 with 12 CPUs and 8.1 GB. The runs of 26 December share one version of the application. The three of 27 December use the application source that is public now.

## Reproduce

```powershell
corepack pnpm simulator --profile g2 --all-features --build            # 200 orders, 100 riders, about 8 minutes
corepack pnpm simulator --profile competition --all-features --build   # 300 orders in 120 seconds, about 14 minutes
corepack pnpm simulator --profile throughput --all-features            # Accelerated trips, about 2 minutes
corepack pnpm simulator --profile recovery --all-features              # Deliberate faults, about 6 minutes
```

A run exits nonzero if any order is unaccounted for or any check fails.

## Summary

| Workload             | Orders | Submitted within | Delivered | Last delivery after first order | Violations | Run and revision                        |
| -------------------- | -----: | ---------------- | --------: | ------------------------------: | ---------: | --------------------------------------- |
| G2, current          |    200 | 60 s             |       200 |                           474 s |          0 | `20261227t155724-3d2e260b` at `9a99813` |
| G2, first run        |    200 | 60 s             |       200 |                           474 s |          0 | `20261226t133113-78e0df43` at `9040bae` |
| Competition          |    300 | 120 s            |       300 |                           801 s |          0 | `20261226t133938-dde8da3d` at `9040bae` |
| Competition, current |    300 | 120 s            |       300 |                           897 s |          0 | `20261227t161114-05d5ea64` at `2786538` |
| Accelerated trips    |    300 | 60 s             |       300 |                           105 s |          0 | `20261226t135331-3ced07ce` at `9040bae` |
| Accelerated, current |    300 | 60 s             |       300 |                         107.8 s |          0 | `20261227t160900-d33600a6` at `2786538` |
| Faults               |     60 | 60 s             |        60 |                           368 s |          0 | `20261226t140441-b7be9973` at `1d3892a` |

G2 and competition ride at 4x travel speed. **The competition workload did not deliver 300 orders within 120 seconds.** Only the accelerated run did, on short synthetic trips.

## G2

The requirement asks for 100 **moving** riders. In the first run all 100 reported GPS, but only 99 moved. One received no order, because 200 orders did not need every rider, and stayed parked.

Riders without work now [patrol near home](SIMULATOR.md#actors) in this profile, and the run fails if any rider never moves. The seed and the orders are the same.

| Riders                         | First run | Current run |
| ------------------------------ | --------: | ----------: |
| Reported GPS                   |       100 |         100 |
| Moved                          |    **99** |     **100** |
| Received work                  |        99 |          98 |
| Only patrolled                 |         – |           2 |
| Shortest distance of any rider |       0 m |     5,208 m |

| State of the current run at 120 s   | Orders |
| ----------------------------------- | -----: |
| Submitted, paid, READY and assigned |    200 |
| Picked up                           |    129 |
| Delivered                           |     10 |

All 200 orders were delivered, the last one 474 s after the first order. Delivery rides covered 284 km. Patrols covered another 279 km and are counted apart. All 200 customer streams received all 800 lifecycle events, and fifteen batches formed. READY to first offer took 0.14 s at the median and 0.41 s at most. No request was rate limited or slower than 500 ms.

## 300 orders in 120 seconds

Orders start on a fixed schedule that does not wait for earlier orders. The largest scheduling delay was 20 ms.

| State at exactly 120 s        | Orders |
| ----------------------------- | -----: |
| Submitted, created and paid   |    300 |
| READY                         |    221 |
| Assigned                      |    206 |
| Picked up                     |    104 |
| Delivered                     |  **6** |
| READY and waiting for a rider |     15 |

All 200 rider slots were taken at that moment, and the live invariant checks found no violation. The last order was assigned at 240 s. The backlog then drained, and the last delivery came at **801 s**, 682 s after the last submission. All 100 riders moved, covering 627 km of modelled delivery travel.

| Stage                                   |   p50 |   p95 |   p99 |   Max |
| --------------------------------------- | ----: | ----: | ----: | ----: |
| READY to first offer                    | 0.2 s |  87 s | 104 s | 122 s |
| Part of that wait with every slot taken |   0 s |  78 s |  92 s | 108 s |
| First offer to acceptance               | 0.9 s | 1.9 s | 2.0 s | 2.0 s |
| Acceptance to pickup                    |  52 s | 402 s | 480 s | 534 s |
| Pickup to delivery                      |  99 s | 253 s | 301 s | 345 s |
| Creation to delivery                    | 248 s | 568 s | 666 s | 711 s |

Percentiles describe each stage separately and do not add up. Riding sets the finish time. HTTP requests took 5 to 9 ms at the median.

All 300 customer streams received all 1,200 lifecycle events. A location reached the customer's stream in 34 ms at the median and 121 ms at most. Ten batches formed, and surge changed the order of 11 offers. No legitimate request was rate limited. These runs do not show that surge shortens waits or that batching shortens travel.

### Repeated on the current version

Checkout, rider selection and repeated acceptance changed after the first run, so the workload was repeated on 27 December with the same seed. Unit tests and builds ran on the same computer meanwhile, so the latencies are not compared.

| State at exactly 120 s      | First run | Current run |
| --------------------------- | --------: | ----------: |
| Submitted, created and paid |       300 |         300 |
| READY                       |       221 |         221 |
| Assigned                    |       206 |         205 |
| Picked up                   |       104 |         103 |
| Delivered                   |     **6** |       **6** |
| Last delivery               |     801 s |       897 s |

All 300 orders were delivered, all 100 riders moved, and every one of the 1200 lifecycle events arrived. There was no violation and no rejected legitimate request. The conclusion is the same: 300 orders are submitted within 120 seconds, not delivered.

The last delivery came 95 s later than in the first run. Two orders account for it. They were assigned by 225 s but picked up only at about 780 s, probably because their riders finished other deliveries first. The median delivery time is about the same (307 s and 303 s) and the 95th percentile is lower (638 s and 677 s). READY to first offer was nearly equal (median 0.20 s in both, p95 87 s in both). Small timing differences can change which rider gets which order, and one run each cannot show a trend.

## Accelerated run

The `throughput` profile tests complete order lifecycles under load. It is not a delivery time estimate. It differs from the competition workload in four ways: trips are short, food is ready at once, travel runs at 10x and orders arrive over 60 seconds. Offer expiry, GPS freshness, rate limits, permissions and capacity are unchanged, and every step still goes through the public API.

All 300 orders were created, paid, offered, accepted, collected and delivered within **105.3 s** of the first order. 97 riders worked and moved, and three received no work.

The run was repeated on 27 December on the current version. It delivered 300 of 300 within **107.8 s** and had no violation. Of the 100 riders, 97 moved.

## Pickup fairness

In Phase 11A one order waited 694 s for pickup. Its rider had accepted it together with another order. After delivering the other one, the rider accepted a third order with a closer kitchen and served that first. All five of the longest waits in that run had been overtaken by a newer order. The cause was the simulator's nearest-stop rule. Dispatch in the application was not involved and has not changed.

Riders now follow an [age rule](SIMULATOR.md#pickup-fairness). To compare the rules on equal terms, the recorded acceptances of two runs were replayed through the simulated rider on a virtual clock. This is a model with fixed acceptance times. It predicted the longest wait of the new run within one second.

| Seconds                                  | 11A run, old rule | 11A run, new rule | New run, old rule | New run, new rule |
| ---------------------------------------- | ----------------: | ----------------: | ----------------: | ----------------: |
| Longest pickup wait                      |               693 |               579 |               535 |               535 |
| Pickup wait p95                          |               328 |               380 |               386 |               400 |
| Mean pickup wait                         |                97 |               122 |               102 |               121 |
| Longest time from acceptance to delivery |               756 |               645 |               724 |               597 |
| Acceptance to delivery p95               |               534 |               478 |               521 |               488 |
| Mean time from acceptance to delivery    |               239 |               240 |               239 |               239 |

- The original order drops from 693 s to 366 s.
- The rule shortens the slowest deliveries. The price is a longer average pickup wait.
- It does not always shorten the longest pickup wait. That wait can come from two long rides in a row. In the development run an order waited 639 s because its rider first collected an older order in the other direction, as the rule requires.
- There is no guaranteed maximum. The 11A and new runs also use different arrival windows, so 694 s and 534 s are not a before and after pair.

## Faults

| Fault                              | Result                                                                                                                                            |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Three offers ignored               | Each expired after 30.1 to 30.2 real seconds. Another rider then delivered each order                                                             |
| Rider silent for 109 s             | No new offer while its GPS was stale, although a slot was free. Both accepted orders were kept and delivered. Offers resumed after a fresh report |
| One of two APIs restarted in 1.4 s | 59 customer streams were open. 25 of them resumed from their cursor. No lifecycle event was lost. Four requests failed in transit                 |
| Worker stopped with 8 READY orders | No offer during the outage. All eight were offered after the restart, the first within 0.6 s, and delivered once                                  |

The first official fault run, `20261226t135535-48222655`, delivered all 60 orders but failed one check. An order returned to the rider who had ignored it, about 105 seconds after the missed deadline. Dispatch allows this after a 30 second cooldown. Every other rider was full or had stale GPS. The check wrongly demanded a different rider. It now follows the [rotation rule](DISPATCH.md#rotation-and-expiration) and requires proof that nobody else was eligible. In the repeated run every ignored order went to another rider, so only the unit tests cover the return of the same rider.

An earlier trial, `20261226t130024-f0b86fb9`, stopped after 103 seconds and found a real defect. `GET /api/admin/delays` returned 500 when a rider with active work had not moved for a while, because a fractional number of seconds broke the response schema. `ae0a3b9` fixes it with regression tests. The public release still has this defect.

Database outages are covered by the [Phase 5C audit](RELIABILITY.md) and were not repeated.

## Reconciliation

After every run, independent SQL checks 28 invariants over the stored history, including duplicate orders, payments and assignments, slot overlap, capacity, offer deadlines and transition order. All counters were zero in every run above. Client counts matched the database, and no request, offer, assignment or slot was left open.

## Slow requests

Phase 11A recorded location and offer requests of up to 1,654 ms. The simulator now logs every request over 500 ms with the duration measured inside the API, and watches its own event loop and new connections. No request reached 500 ms in any official run. The slowest location request took 258 ms. The earlier outliers did not return, so **their cause remains unknown**. No timeout, pool or limit was changed.

## Replay for the web client

[demo.json](replay/demo.json) is a recorded simulation with 60 delivered orders, 20 riders and seven confirmed batches, exported from run `20261226t131552-f8e264b0`. It has 4,217 events in 575 KiB, or 53 KiB compressed. See the [format](SIMULATOR.md#frontend-replay).

The competition timeline covers movement until the last delivery. It keeps every second movement report of each rider, and no rider with work has a gap longer than 10.1 seconds.

## Limits

- Travel uses straight lines, a detour factor and a fixed speed. There are no roads or traffic.
- Everything shares one computer, so latency does not predict production.
- Each workload is one seeded run. Concurrent requests interleave differently each time.
