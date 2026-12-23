# Order support and delay review

Phase 7A runs without an AI service. M7 still requires verified hosted tool calling in Phase 7B. The [provisional HTTP contract](API_CONTRACT.md#support-and-delay-review-provisional) and Swagger UI at `/docs` describe both routes.

## Execution and trust

```mermaid
flowchart LR
  Q[POST support question] --> Auth[JWT and active customer]
  Auth --> Own[Order ID and owner join]
  Own -->|One SQL statement| Facts[Frozen safe evidence]
  Facts --> Tools[Bound read-only tools]
  Tools --> Answer[Validated facts and fixed phrases]
  Admin[GET admin delays] --> Window[Admin guard and bounded SQL window]
  Window --> Policy[Delay policy]
  Policy --> Page[Filtered page and counts]
  Tools --> Policy
  Policy --> Answer
```

The question never reaches SQL. After authentication, the projection joins the requested order to the active customer again. A missing join conceals a foreign order. PostgreSQL supplies one statement timestamp and one MVCC snapshot across lifecycle events, successful settlement, dispatch request, offers, active assignment and the current eligible rider location. The query reuses the tracking projection, including PostGIS distances, and adds support fields only on these reads. The connection returns to the pool before tools run.

The API discards raw locations, rider and offer IDs, distances, addresses, actor details and cancellation text before binding the tools. A shared rider can lower ETA confidence. The support projection suppresses the multiple-assignment diagnostic. Only the authorized order ID is exposed. Request logging excludes bodies, URLs, headers and raw errors. Answers never echo question text. Responses use no-store.

## Tool interface

The provisional [registry](../apps/api/src/support/tools.ts) exports JSON Schema definitions. All six accept exactly `{}`, described by `{"type":"object","properties":{},"required":[],"additionalProperties":false}`. An exact name lookup rejects unknown names and nonempty or malformed arguments. The functions close over one immutable projection and receive no database, network or filesystem capability.

| Tool                    | Output                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------------- |
| `get_order_status`      | Authorized order ID, current status, payment, refund review flag and as-of time                               |
| `get_order_timeline`    | Creation, settlement and active assignment times, ordered sequence, status and occurrence time for each event |
| `get_rider_location`    | GPS freshness, permitted receipt age, estimator speed source and capped stall duration                        |
| `get_delivery_eta`      | [Stage, method, confidence, reason, timestamps and bounds](ETA.md)                                            |
| `get_dispatch_history`  | Searching, active assignment and valid pending flags, recent offer and expiry counts, truncation indicator    |
| `classify_delay_reason` | Shared stage classification, delay flag, timing, quality and suggested action                                 |

Status, ETA and classification supply every response. Assigned stages read location evidence, dispatch reads the offer tool and terminal answers read the timeline. `tools_used` records successful calls in order. The client receives just the classification code and delay flag alongside its answer and structured ETA.

The English resolver normalizes case, punctuation, contractions and spaces. It distinguishes `WHERE_IS_ORDER`, `DELAY_REASON`, `DELIVERY_ETA`, `ORDER_STATUS`, `PAYMENT_STATUS`, `DELIVERY_COMPLETE` and `CANCELLATION_STATUS`. Unrecognized or conflicting matches lead to `UNKNOWN` with a verified summary. Keyword matching can miss paraphrases. It has no authority to change state or select an order.

The renderer derives claims from the tool outputs. It validates ordered, finite, nonnegative integer ETA bounds around the estimate and rounds outwards to minutes. Elapsed durations use completed seconds. Missing or future timestamps yield unknown duration. Actual delivery uses the recorded event time. Cancelled orders have no live estimate. A refund flag indicates a requirement only. No payment instruction, support contact, cancellation explanation or external refund outcome is generated.

## Classification policy

Thresholds come from the [ETA configuration](../apps/api/src/eta/config.ts) and location freshness policy. Equality reaches the limit. `is_delayed` describes the **current stage allowance**. True means reached, false means still within and null means inapplicable or unconfirmed. There is no stored original delivery deadline. No conclusion about a missed promise, guaranteed on-time arrival or eligible fleet size is justified.

| Stage                    | Evidence and priority                                                                                                                                                                                                                                                                                                                          |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Terminal                 | `DELIVERED` and `CANCELLED` override older conditions. Duration spans creation to the recorded event.                                                                                                                                                                                                                                          |
| Awaiting payment         | Actual pending payment gives `PAYMENT_PENDING` with null delay. A failed payment has no inferred cause.                                                                                                                                                                                                                                        |
| Paid PLACED              | 90 seconds from successful payment gives `RESTAURANT_ACCEPTANCE_DELAY`.                                                                                                                                                                                                                                                                        |
| ACCEPTED                 | 480 seconds from acceptance gives `PREPARATION_DELAY`.                                                                                                                                                                                                                                                                                         |
| READY without assignment | A dispatch handoff gives `DISPATCH_WAIT`. At 120 seconds from READY the delay flag becomes true. A persisted EXPIRED record then takes priority as `OFFER_TIMEOUT`. ETA becomes unavailable at 180 seconds.                                                                                                                                    |
| Assigned READY           | 135 seconds from assignment (90 travel plus 45 collection) gives `PICKUP_DELAY`. This is a provisional allowance.                                                                                                                                                                                                                              |
| Both assigned stages     | A stale receipt (at least 60 seconds) takes priority as `RIDER_OFFLINE`, then `MOVEMENT_STALLED` from fresh estimator evidence (at least 25 seconds since both the stage start and significant movement, capped at 90). These codes describe observations. The delay flag still measures pickup before collection and stays null after pickup. |
| Other                    | `WITHIN_ALLOWANCE` applies to measurable early acceptance, preparation and fresh pickup stages. `UNKNOWN` covers insufficient evidence and ordinary post-pickup travel without a deadline.                                                                                                                                                     |

The newest 100 offers are counted by indexed attempt order with one lookahead. Truncation makes the counts lower bounds. A pending offer must be unexpired. Expiry does not imply rejection. Retry counters cannot establish current eligibility. Historical expiries cannot supersede an active assignment. A missing reading has no receipt age. A stale reading cannot explain why updates stopped. Movement observations give no evidence of traffic, accidents or intent.

## Operations and future provider

`GET /api/admin/delays?scope=active&limit=20` requires an ADMIN token. Each read examines at most 100 UUID-ordered candidates with one lookahead. Filtering precedes the result limit. Follow `next_after` as `after` until null, including across empty windows. Each request sees a fresh snapshot so concurrent changes can alter later results. Page counts cover returned items only. No global count or persisted monitoring table is required.

Observed seconds and threshold describe the primary condition (receipt age or stall time for telemetry codes). Quality is LIMITED for unknown or missing timing, HEURISTIC for thresholds, OBSERVED for recorded conditions. ETA availability means a current geographic estimate. Suggested actions are read-only hints. Refund review takes priority on flagged cancellations.

Phase 7B must test a real provider with the authorized question and only the bound tool definitions. Keep model-selected calls inside the allowlist, bound time and calls, validate structured selections against the same status, classification, elapsed times and arrival bounds, and retain server-side rendering. Never give model text authority over identity, order choice, mutations or payments. On timeout, invalid selection or outage, use the deterministic path. No provider integration or outage claim is made here.

## Local verification

Build with `docker build -t tomato-live-api:smoke .`, then run `node apps/api/scripts/support-bench.ts` from the root with the pinned Node. The script uses the existing disposable Docker harness with loopback ports, two production APIs with embedded dispatch and a fresh PostGIS database. Each run writes an exclusive summary under the ignored `.tools` directory. Admin verification uses a locally issued test JWT for a persisted admin. Only the controlled delay fixture ages the successful payment timestamp.

## HTTP evidence on 23 December 2026 IST

The production-image run provisioned two customers, one restaurant and two riders. It created an order, submitted a signed webhook, advanced through restaurant acceptance and readiness, accepted a real offer, collected the order, moved the rider and delivered. The other customer received 404. The two API logs contained neither the test question marker nor the buyer token. The controlled second order and admin filter agreed on RESTAURANT_ACCEPTANCE_DELAY.

| Stored status       | Answer returned                                                                                                                              |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| PLACED              | Your order was placed. Payment is pending.                                                                                                   |
| PLACED              | Your order is awaiting restaurant acceptance. Payment succeeded.                                                                             |
| ACCEPTED            | Your order has been accepted and is being prepared.                                                                                          |
| READY               | Your order is ready. We are looking for a rider. The wait is within the estimated dispatch allowance.                                        |
| READY               | Your order is ready. A rider is assigned and pickup is pending. Estimated arrival in 2 to 11 minutes.                                        |
| PICKED_UP           | Your rider has collected your order. Estimated arrival in 2 to 8 minutes.                                                                    |
| DELIVERED           | Your order was delivered. Recorded at 2026-12-23 07:17 UTC.                                                                                  |
| PLACED (controlled) | Your order is awaiting restaurant acceptance. It has been 1 minute and 35 seconds since payment. The estimated acceptance window has passed. |

### Focused measurements

Local Windows Docker Desktop, Node 24.24.0, PostgreSQL 17.12 and PostGIS 3.7.0. HTTP timings include client JSON decoding. The test alternated two APIs, four orders (unpaid, paid, preparing and collected) and questions on status, delay and ETA. Each trial had zero unexpected failures. Each pool retained its existing limit of ten connections. Session peaks sample PostgreSQL client backends, excluding the sampler and dedicated tracking listeners, every 5 ms plus query time. They include dispatch activity and can miss short peaks. Active means executing SQL, not every checked-out connection.

| Trial and workload | Successful |       p50 / p95 / p99 ms | Peak sessions / active |
| ------------------ | ---------: | -----------------------: | ---------------------: |
| Initial sequential |        100 |      6.78 / 9.05 / 32.73 |                  6 / 1 |
| Initial concurrent |        100 | 188.08 / 245.50 / 260.86 |                20 / 10 |
| Final sequential   |        100 |      5.63 / 7.05 / 19.19 |                  5 / 1 |
| Final concurrent   |        100 | 210.70 / 293.14 / 298.36 |                20 / 18 |

Twenty successive SSE openings measured time to first snapshot. Initial p95 rose from 34.93 ms alone to 94.62 ms alongside the support burst. Final baseline p50/p95/p99 was 32.69/34.71/35.89 ms and the overlapping batch measured 31.68/116.84/211.42 ms. This small sample includes openings after the burst ended. It shows tail contention during the batch, with no evidence about sustained frame throughput. These runs used different generated geography. The initial trial preceded final validation and dispatch projection changes.

A Kysely query counter in the real PostgreSQL integration suite measured two statements per authorized question for three and four tools, and two for an admin page over 101 orders. One verifies the actor and one reads evidence. Extra in-memory calls add no round trips. The bounded offer test persisted 101 expiries and verified the lower-bound wording.
