# Order support and delay review

Phase 7B completes M7. The owning customer can use hosted tool selection with deterministic fallback. Operations review always runs locally. The [provisional HTTP contract](API_CONTRACT.md#support-and-delay-review-provisional) and Swagger UI at `/docs` describe both routes.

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

The English resolver normalizes case, punctuation, contractions and spaces. It distinguishes `WHERE_IS_ORDER`, `DELAY_REASON`, `DELIVERY_ETA`, `ORDER_STATUS`, `PAYMENT_STATUS`, `DELIVERY_COMPLETE` and `CANCELLATION_STATUS`. Unrecognized or conflicting matches lead to `UNKNOWN` with a verified summary. A second, looser set of phrases for delivery estimates and rider assignment applies only when nothing else matched, so it cannot change a question that already resolved. "What is the estimated delivery time?" gives `DELIVERY_ETA`. "Has a rider been assigned?" gives `ORDER_STATUS`, and before READY or after pickup the answer also reads the dispatch tool. Neither names the rider. Keyword matching can still miss paraphrases. It has no authority to change state or select an order.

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

For a verified shared estimate, the direct pickup threshold alone cannot establish a delay. At or beyond 135 seconds the classifier returns UNKNOWN with a null delay flag unless higher priority movement evidence applies. Support can explain that its estimate accounts for a shared route. The provider receives only the compact stage and minute range for the ETA tool. Final rendering uses the refreshed owner snapshot and never attributes a delay to a partner.

The newest 100 offers are counted by indexed attempt order with one lookahead. Truncation makes the counts lower bounds. A pending offer must be unexpired. Expiry does not imply rejection. Retry counters cannot establish current eligibility. Historical expiries cannot supersede an active assignment. A missing reading has no receipt age. A stale reading cannot explain why updates stopped. Movement observations give no evidence of traffic, accidents or intent.

## Operations

`GET /api/admin/delays?scope=active&limit=20` requires an ADMIN token. Each read examines at most 100 UUID-ordered candidates with one lookahead. Filtering precedes the result limit. Follow `next_after` as `after` until null, including across empty windows. Each request sees a fresh snapshot so concurrent changes can alter later results. Page counts cover returned items only. No global count or persisted monitoring table is required.

Observed seconds and threshold describe the primary condition (receipt age or stall time for telemetry codes). Quality is LIMITED for unknown or missing timing, HEURISTIC for thresholds, OBSERVED for recorded conditions. ETA availability means a current geographic estimate. Suggested actions are read-only hints. Refund review takes priority on flagged cancellations.

## Hosted inference

The [architecture diagram](../ARCHITECTURE.md#support) shows the two rounds. The adapter uses native fetch against the fixed Groq chat completions endpoint and rejects redirects. Both [GPT-OSS models](https://console.groq.com/docs/tool-use) support local tools. Groq documents [strict structured responses](https://console.groq.com/docs/structured-outputs) separately from tool use. We keep them in separate requests with [low reasoning effort](https://console.groq.com/docs/reasoning). No SDK, plugin framework or database migration is needed.

1. Authenticate, require CUSTOMER, read the owned order and release the connection. A conservative filter reconstructs a lowercase question from a small English and Romanized Hindi vocabulary. Unknown words, digits, most punctuation, non-ASCII letters or more than 240 characters keep the entire question local. This intentionally misses some safe paraphrases. The public limit remains 500 code points.
2. Send only the filtered words, versioned instructions and the six registry definitions. Require a [local function call](https://console.groq.com/docs/tool-use/local-tool-calling). Validate the whole batch before execution. Accept one to six function calls with unique bounded IDs and empty JSON objects. Each argument string is at most 64 characters. Distinct IDs requesting the same tool share a result. The deployed prompt asks for the most relevant function. Multiple calls were exercised offline.
3. Rebuild the assistant call metadata and attach one tool message per ID. Status contributes lifecycle and payment, timeline contributes milestone names, location contributes freshness, ETA contributes stage and an optional rounded range, dispatch contributes flags and a bounded expiry count, and delay contributes code, flag and observed seconds. No SQL row, raw customer text, application credential, actor or order ID, contact information, precise location, other assignment, slot, private operations field or cancellation narrative is included. The provider receives its own credential as transport authentication. Never send customer or competition data through the live verifier.
4. Ask for a strict JSON plan without tools. For example, `{"intent":"DELAY_REASON","claims":["DELAY"]}`. The server narrows the schema to the executed tools and independently checks the response. STATUS and PAYMENT require the status tool. TIMELINE, LOCATION, ETA, DISPATCH and DELAY each require the corresponding tool above. The intent needs a compatible primary claim. Duplicate, empty, unknown or unsupported claims, extra keys, numerical assertions, prose and another tool loop fail validation. No field can specify a lifecycle state, delivery promise, cause, external action or mutation.
5. After any attempted inference, run the authorized statement once more and recheck bearer expiry. Only the final snapshot supplies rendered values and `as_of`. Claims name categories, so a delivery supersedes an ETA and a cancellation suppresses travel text. A lost authorization or failed read takes the HTTP error path. A change committed after this statement belongs to the next read. No answer cache or further inference loop exists.

The application renders all sentences. The model selects the relevant evidence and interpretation. The response lists unique tools in first-use order across both snapshots, including the mandatory response fields and stage-specific policy checks. Structured diagnostics separate model-selected names from this combined list. They include validated claim names, elapsed milliseconds, outcome, request and reported token counts. They exclude prompts, questions, headers, raw responses and provider exceptions.

### Failure policy

[Runtime settings](DEPLOYMENT.md#optional-hosted-support) default to local operation. Each admitted workflow takes one slot for at most two requests, no retries, with one seven-second abort timer and a 32 KiB streamed response limit per round. Shutdown aborts active calls. Busy or cooling APIs immediately use local support. Transport failures, timeouts and HTTP errors open a cooldown of 15 seconds by default. [Retry-After](https://console.groq.com/docs/rate-limits) can extend the cooldown to two minutes, including quota and throttling responses. Admission resumes automatically. Invalid JSON, unsupported plans and invalid calls fall back on that request. Only a validated two-round workflow yields `AI_ASSISTED`.

### Request budgets

Every hosted question is charged before its first provider request, in one short PostgreSQL transaction that ends before inference starts. It always costs two requests, also when the call fails. The rows in `ai_reservations` hold a time, a request count and, for demonstrations, two keyed digests. They hold no address, question or order, and go after two days. The limits apply across API processes, restarts and new demonstrations.

| Limit                                               | Default | Setting                        |
| --------------------------------------------------- | ------: | ------------------------------ |
| Provider requests a UTC day, for everyone           |     400 | `SUPPORT_AI_DAILY_REQUESTS`    |
| Part of them that demonstrations can never use      |     200 | `SUPPORT_AI_RESERVED_REQUESTS` |
| Questions of one demonstration                      |       2 | `DEMO_SUPPORT_AI_PER_SESSION`  |
| Demonstration questions of one address in an hour   |       5 | `DEMO_SUPPORT_AI_PER_IP_HOUR`  |
| Demonstration questions a UTC day                   |      40 | `DEMO_SUPPORT_AI_PER_DAY`      |
| Demonstration questions at once, in one API process |       1 | Fixed                          |

Demonstrations stay on fixed rules unless `DEMO_SUPPORT_AI_ENABLED=true`. When a limit is reached, or the budget cannot be checked, nothing is sent and the local answer is labelled `DETERMINISTIC`. The trace names the reason as `exhausted` or `unverified`.

**These are request counts, not a spending cap.** Cost depends on the provider's prices and tokens. Set a limit in the provider console as well. Evaluator accounts are free to create, so somebody could still use up the ordinary share of a day. Answers then come from the local rules.

The concurrency and cooldown are local to one API instance. Optional [request limits](RATE_LIMITING.md#support-and-inference) bound each customer across all APIs. These controls are independent of database pools, tracking, dispatch, payments and readiness.

## Hosted verification

On 23 December 2026 IST, `corepack pnpm support:live` made eight real requests to `openai/gpt-oss-120b`. All four answers were `AI_ASSISTED`. The table reports the provider-selected function, validated claim, measured time over both rounds and summed provider token usage.

| Question                                 | Tool and claim                  |   ms | Tokens | Customer answer                                                                                                                              |
| ---------------------------------------- | ------------------------------- | ---: | -----: | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Where is my order?                       | `get_order_status` → STATUS     | 1264 |    742 | Your order was placed. Payment is pending.                                                                                                   |
| Why is my order delayed?                 | `classify_delay_reason` → DELAY |  946 |    731 | Your order is awaiting restaurant acceptance. It has been 1 minute and 35 seconds since payment. The estimated acceptance window has passed. |
| How much longer should I expect to wait? | `get_delivery_eta` → ETA        |  985 |    725 | Your order has been accepted and is being prepared. Estimated arrival in 5 to 22 minutes.                                                    |
| Has someone collected my food yet?       | `get_order_timeline` → TIMELINE |  881 |    778 | Your order is ready. We are looking for a rider. Pickup has not been recorded.                                                               |

The last question resolves to UNKNOWN with the local keyword detector. The 2,976 tokens and timings describe one synthetic order at four points in its lifecycle. The script ages the isolated payment receipt by 95 seconds to demonstrate delay. These are functional checks. Production latency, quota headroom, general language accuracy, Hinglish quality and the 20B model remain unverified.

To repeat locally, start Docker and configure the ignored `.env` with AI enabled and a valid Groq key. Run `corepack pnpm support:live`. It refuses CI, uses disposable PostGIS and generated actors, stops at the first failure, caps outgoing requests at eight, and has a two-minute watchdog. It reports only synthetic answers and sanitized diagnostics. No real provider calls occur in the automated suites.

Offline tests use controlled HTTP responses and a loopback provider with two real rounds through the API. They force invalid output, HTTP failures, throttling, timeout, shutdown, actor revocation and state transitions. While round two was blocked, ten simultaneous transactions acquired ten distinct backend PIDs through the API's ten-slot pool. After releasing those test transactions, checkout, signed payment, tracking and GPS continued on that same API while inference remained blocked. A second question returned local support immediately.

## Phase 7A local benchmark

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
