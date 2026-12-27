# Technical walkthrough

## Phase 13A production release

1. **How can a release be undone?** Image, page and settings each have their own version and switch. The page changes with one link, a feature with one setting, and the API with the previous image. The new migrations only add to the schema, so the old image also runs on it. A [rehearsal](DEPLOYMENT.md#phase-13a-release) went forward, back and forward again before production was touched.
2. **Why turn features on one at a time?** After each switch one small order went from checkout to delivery. If something had failed, only one change could have been the cause. Demonstrations came last, because anyone can start one and they rely on the limits per client.
3. **Why trust exactly one proxy address?** The API sees every visitor as the Docker gateway, so all of them would share one login allowance. Trusting everyone would let a visitor choose an address in a header. Nginx overwrites that header, and the API believes only the gateway. A production request with forged headers was counted against its real address.
4. **What caused the failed acceptances?** One hundred simultaneous accepts each held a pooled connection while waiting for the same order lock. On a starved database the last ones waited more than two seconds and got a 500. The stored result was always right. A retry of an acceptance that is already committed now reads one snapshot and [returns before any lock](DISPATCH.md). A database with almost no CPU can still time out.
5. **Can the public demo cost money?** No. Its questions are answered by fixed rules even while hosted support is on. Evaluator accounts can still reach the hosted model, limited per actor and address but with no total budget.

## Phase 12B live demonstration

1. **How does the browser use the real API?** Each role calls the same public routes an evaluator would, with its own token, on the same origin. The [guide](FRONTEND.md#live-demo) shows a step as done only after the server has confirmed it.
2. **Why is the payment signed on the server?** The signing secret would let anyone settle any order. The page therefore sends only an order ID. The server checks that the order belongs to the caller's open demonstration, takes the amount from the database and sends its event through the normal webhook.
3. **How are demonstrations kept apart?** The server gives three new actors one session ID. Checkout and rider selection compare it, so a demo rider never meets an evaluator's order and the other way round. The figures for the city leave demonstrations out.
4. **How does an authenticated stream work in a browser?** `EventSource` cannot send a header, and a token in the address would end up in logs. The page reads the response of `fetch` piece by piece, sends `Last-Event-ID` after an interruption, and stops for good after a delivery, a cancellation or a refused token.
5. **Who enforces the roles?** Only the server. The page hides or disables what is not possible, and the tests send the same requests directly and expect 401, 403, 404 or 409.
6. **What is the estimate based on?** Distance, speed and stage, and the rider's other order if there is one. It is shown with its range. Without a fresh position the page says why there is no estimate.
7. **How is support kept to the facts?** The answer comes from the order's own record. If a model is enabled, it only helps to understand the question. The page shows which way was used and never keeps the questions.
8. **What does the operations map show?** The number of waiting orders and free slots in areas of about one kilometre. A zone's outline follows from its ID, so no address or rider position is sent. A rider near a border counts in several zones, so the size of the fleet is a separate number.

## Phase 12A web client

1. **How does the replay rebuild the operational state?** A pure reducer applies the recorded events in order, with the same rules as the backend. An offer does not assign a rider, and a placed order does not count as paid. The [client](FRONTEND.md#replay) validates the whole file first and shows an error instead of filling a gap.
2. **Why is it labelled as a recorded simulation?** The orders, places and payments are synthetic and already over. Showing them as live would be false. Times count from the start of the recording, final results stay in their own dialog, and an estimate appears as the customer received it.
3. **How does rider interpolation work?** Reports are about five seconds apart, and the marker moves on a straight line between two of them. This is only for display. After a long silence the rider waits at the last point, because an idle rider sends nothing.
4. **How does seeking stay deterministic?** The state is a function of time alone. A jump takes the last saved state before that time and applies the remaining events, fewer than 64. A test compares jumps in both directions with a replay from the beginning.
5. **How is a batch shown?** The recorded `route_confirmed` event gives the rider, both orders and the stop sequence. The map numbers the stops, and completed ones move to the history. Lines are direct because no road route was recorded, and no distance saving is claimed.
6. **How does the page stay responsive with thousands of events?** Events are indexed once. One loop moves the markers and the playhead without React, which hears only about changed state, ten times a second at most. Markers have their own canvas. As map layers they made the city repaint about 95 times a second, and now it repaints only when the camera moves.

## Phase 11B competition workloads

1. **Why did one pickup wait 694 seconds?** The simulated rider always chose the nearest stop. After each delivery it accepted another order with a closer kitchen and served that first. The dispatch policy in the application was not involved. The [fairness rule](SIMULATOR.md#pickup-fairness) lets a newer collection go first only while every older order stays inside an age limit.
2. **Is that a guarantee?** No. It limits which stops can go first. The remaining rides can still be long, so there is no maximum pickup time. Protecting old orders also makes some newer ones wait longer. The [comparison](COMPETITION_RESULTS.md#pickup-fairness) shows both effects.
3. **What does the 120 second checkpoint show?** Orders arrive on a fixed schedule for 120 seconds, whatever the backend does. The checkpoint counts submitted, assigned and delivered orders separately at that moment. The rest are then delivered, and the drain time is reported on its own.
4. **Why is there an accelerated run?** At 4x travel, the rides alone take longer than 120 seconds. The [throughput profile](COMPETITION_RESULTS.md#accelerated-run) uses short synthetic trips and 10x travel to put complete lifecycles under load. It says nothing about real delivery times. Offer expiry, GPS freshness and rate limits keep real time.
5. **How are failures tested?** The [recovery profile](SIMULATOR.md#deliberate-faults) ignores offers, silences a phone, restarts an API and stops the worker while orders are active. Each fault has a check against stored history, and a failed check fails the run.
6. **Can the web client trust the replay?** The [replay](SIMULATOR.md#frontend-replay) is exported only from a run that passed. It is versioned, labelled as a recorded simulation and validated for order, references, coordinates, final states and credentials.

## Phase 11A competition simulator

1. **Why use real HTTP instead of inserting orders?** Inserted rows skip authentication, signatures, validation, locks and rate limits, which are the parts under test. The simulator changes orders only through the [public contract](SIMULATOR.md#actors), so a result covers the whole path.
2. **Why reconcile with SQL afterwards?** Each response describes one moment to one caller. Only the stored history shows whether a slot overlapped, a payment settled twice or a rider exceeded capacity between two reads. A [violation](SIMULATOR.md#independent-reconciliation) fails the run even if every response was 200.
3. **What does a seed fix?** Locations, prices, arrivals, cooking times and special orders. It does not fix how concurrent requests interleave, so two runs can assign different riders. Compare totals and cohorts, not individual orders.
4. **Why does simulated travel differ from a real trip?** Riders move in straight lines at a fixed speed with a detour factor. There are no roads or traffic, and modelled time runs four times faster. Offer deadlines, GPS freshness and latency keep [real time](SIMULATOR.md#movement-and-clocks).
5. **How can one process run hundreds of actors?** Actors are small asynchronous loops. They share one timer queue and at most 32 requests in flight. Streams keep counters instead of frames, and samples and events have fixed limits.
6. **How is production protected?** There is no target option. The simulator starts its own containers, accepts only literal loopback addresses, refuses redirects and remote Docker, and checks a [database marker](SIMULATOR.md#safety-boundaries) before any direct write.
7. **How are feature configurations compared fairly?** Keep the image, seed, counts, movement rules and host fixed and change one flag. Independent work uses the nearest legal stop, so the baseline is not made slow on purpose. Run one trial at a time, alternate the order and report every trial.

## Phase 10 distributed rate limiting

1. **Why is a process-local limit insufficient?** Two APIs would each grant a full allowance, and a restart would clear it. Run `pnpm limits:smoke` and watch one actor alternate between containers.
2. **How is the limit atomic?** One [conditional upsert](RATE_LIMITING.md#atomic-shared-state) decides under the row lock. A waiting request evaluates the row left by the previous one. In the race test 100 parallel calls admit exactly 10.
3. **Why limit actors instead of addresses?** All 410 evaluator actors can share one address. The actor comes from the verified token, so headers cannot choose another allowance. Login has no actor yet, so it uses the address.
4. **How do bursts work?** One timestamp may run ahead of the clock by up to the burst. Support allows ten at once, then one every six seconds. There is no window boundary to exploit.
5. **How is Retry-After calculated?** Subtract the allowed backlog from the current backlog and round up to a whole second. Waiting that long always admits one request, unless the same actor spends it elsewhere.
6. **Why exempt payment callbacks?** Checking the signature costs less than recording a counter, and an address limit could block a valid settlement. Signature, replay and amount checks still protect the route.
7. **What stops the table growing?** Each subject has one row per policy. A past timestamp means the same as no row, so small batches can delete it without changing any decision.
8. **What happens when PostgreSQL fails?** Login, provisioning and support return 503. Other routes skip the limit, and keep their normal checks. An undecided request is never called a 429.

## Phase 9 surge-aware assignment

1. **How is demand measured?** Group paid READY pickups with open requests and no valid pending offer into [kilometre cubes](SURGE.md#demand-and-supply). A future retry still contributes demand.
2. **Why count slots?** A rider with capacity two and one reservation contributes one free slot. An overdue offer occupies its slot until release commits.
3. **How does surge change assignment?** Compare the [first 200 offers](SURGE.md#results). The worker selects an order first, then asks the existing reservation query for its nearest eligible rider.
4. **How is proximity preserved?** PostGIS checks the exact pickup and configured radius. Rotation, cooldown, fresh GPS and available capacity still apply.
5. **How does aging protect old work?** The maximum advantage is 30 seconds. A normal order at least that much older wins a comparison with new critical work. The original READY clock survives retries.
6. **How do expired offers recover?** A dedicated claim checks expiry first. The worker locks the order, rechecks its request and commits release before matching again.
7. **What if pressure fails?** Workers use the original due queue and retry the refresh. The admin route returns 503 for unavailable evidence.
8. **Why can results vary?** Worker races, GPS changes, retry jitter and expiry move individual orders between waves. Compare fixed cohorts and include the older group's wait.

## Phase 8B customer tracking

1. **Why do arrivals differ?** Walk through the [two prefixes](ETA.md#confirmed-shared-deliveries). Each ends at its own handoff and includes service at every preceding stop.
2. **Why refresh another order?** Accept B on a second API. A's stages can stay fixed while the confirmed path changes. Watch A's `eta` without a new GPS ping.
3. **Why use NOTIFY?** The trigger sends only IDs at commit. The gateway rereads authorized database state. Reconciliation handles missed wakes, and replay keeps its existing lifecycle cursor.
4. **What stays private?** Compare the rider route with both customer streams. Only the rider sees the stop list. A shared live position can still reveal movement patterns.
5. **How do we test savings?** Compare the [matched workloads](BATCHING_BENCHMARK.md) against riders choosing the nearest legal stop. Count each executed leg once and report the planner's sequential comparison separately.
6. **What happens after cancellation?** The transaction retires the route, releases the cancelled slot and wakes both members. One stream closes. The remaining assignment uses the direct model.
7. **Why is arrival uncertain?** The model uses geographic distance, recent speed and fixed service time. A slower rider or revised stop order can increase the estimate. Traffic and actual roads are unmeasured.

## Phase 8A two-order batching

1. **Where does the decision happen?** Show the worker reserving the nearest slot, then accept two offers in reverse order. The second acceptance confirms a compatible pair.
2. **What earns the savings?** Compare all six routes in the [worked example](BATCHING.md#worked-http-example). The shorter sequential trip already includes both pickups. The selected route saves 2,001.51 m while delaying A by 45 s and B by 75 s.
3. **Why is there no partner lock cycle?** Each writer locks its own order, then the profile. A fresh read sees its partner. Explain the foreign-key lock compatibility and the single active route index.
4. **What happens if the rider deviates?** Pick up B first. The plan drops PB, advances its version and recomputes the remaining stops. Delivery or cancellation retires the route and releases one slot.
5. **What survives restart?** Read the same route ID and version with the owning rider token. Show the independent and empty responses, then compare customer ETA before and after retirement.

## Phase 7C public verification

Start with [health](https://13.200.89.70/health), [readiness](https://13.200.89.70/ready) and [Swagger](https://13.200.89.70/docs). Use the local setup below for seeding and outage demonstrations. Never stop the public database for a walkthrough.

For an authorized live check, use the pinned Node runtime and `node apps/api/scripts/public-smoke.ts --live` from the repository root with the organizer value in the ignored local `COMPETITION_PAYMENT_WEBHOOK_SECRET` setting. The opt-in script creates three synthetic actors and one persistent order. It checks authorization, checkout replay, payment, dispatch, tracking through the proxy and delivery. One support question permits up to two provider requests. Only `AI_ASSISTED` confirms a validated hosted answer. Keep bearer tokens in memory. Do not run this as a recurring probe.

Append `--pause` for a scheduled restart test. At the prompt, restart only the API from the current release directory with the [deployment Compose wrapper](DEPLOYMENT.md#provisioning-notes) and `dc restart --no-deps api`. Wait for readiness, then press Enter to verify the completed order and replay from the saved SSE cursor. Record the order's `actors.eval_batch_id` through the customer link and check one completed offer with no occupied slot. See [verification results](../PROGRESS.md).

Start the database, run the migration and start the API using the [README commands](../README.md#local-setup). Open `/docs` and inspect `/docs/json`. A request to an unknown path shows how the API returns a machine-readable error and attaches the request ID. In a local demo, stop the development database to show `/health` returning 200 and `/ready` returning 503. Start it again and wait for readiness to recover.

Seed demo accounts and log in as a customer. Call `/api/auth/me` and read the same UUID on `/api/actors/:id`. Try the same read for a rider, then repeat with an admin token to demonstrate the route's explicit admin grant. Enable the evaluator in an isolated environment, run the 410-actor example and use one returned token to call `/api/auth/me`. [PowerShell examples](../README.md#test-logins).

## Phase 6A tracking questions

1. **Why SSE for tracking?** The customer reads changes in one direction. SSE provides browser-readable framing, heartbeats and cursor IDs over the existing HTTP service.
2. **Why use PostgreSQL notifications?** A write can land on another API or the worker. The database sends a wake only after commit, and every listening API reads from the same authority.
3. **Why reread PostgreSQL?** Notifications can disappear during listener downtime. History persists lifecycle transitions, while each latest GPS row is sufficient to restore the current marker.
4. **What does reconnect replay?** The cursor identifies the last lifecycle sequence and the frame type. A valid order cursor replays later lifecycle transitions, then a snapshot restores current payment, assignment and permitted location.
5. **How is exact location scoped?** The same MVCC snapshot checks the owning active customer and joins coordinates through one accepted offer on a paid READY or PICKED_UP order. Delivery and cancellation remove position access in that read.
6. **How does it scale without exhausting the pool?** One listener per tracking process and a single bounded batch query share work across local streams. Active client sockets hold no pool connections.
7. **What happens to a slow customer?** The first write reporting backpressure closes the stream. The client resumes from its last complete frame and can recover lifecycle events without an unbounded buffer.
8. **How does the listener recover?** It reconnects with bounded jitter, registers `LISTEN`, then refreshes all subscriptions. A periodic reconciliation also covers silent gaps.
9. **Why does shutdown need explicit SSE cleanup?** An SSE request remains an active HTTP response even when it sends nothing for seconds. The API closes tracking streams before draining ordinary responses and the pool.
10. **Where does ETA go?** The current snapshot includes ETA, and meaningful changes arrive as `eta` events. Terminal events carry zero at actual delivery or unavailable on cancellation.

## Phase 7B hosted support questions

1. **What makes this real function calling?** Groq sees the registered definitions, chooses a function and supplies its call ID. The API executes that function and sends its compact result back under the same ID. The second round selects an intent and claim categories.
2. **Who controls the facts?** The model can interpret “Has someone collected my food yet?” as a timeline question. Only recorded milestones establish pickup. The API formats dates, estimates and status from verified evidence.
3. **How does a call reach local code?** Validate the entire batch, match names against the six definitions, require empty JSON objects and dispatch through `bindTools`. Duplicate names share one result per snapshot. The provider cannot invoke a URL or submit SQL.
4. **How are customers isolated?** JWT verification, stored activity and role checks precede an owner-scoped join. The model receives neither an order selector nor an actor selector. A foreign order yields 404 before any inference.
5. **How do you stop invented claims?** A plan must contain an allowed intent and supported claim names. The application checks each against actual executed tools and rejects extra fields. Even a false premise about delivery cannot override current status.
6. **Why keep local support?** Sensitive questions, outages and busy periods still need useful answers. The Phase 7A resolver and the same factual renderer produce `DETERMINISTIC` answers without another external attempt.
7. **What happens on 429?** The workflow stops. A process-local cooldown respects longer retry guidance up to two minutes. Other customers get local support during that interval. Ordinary routes remain available.
8. **Why release PostgreSQL first?** A provider can wait seconds. The loopback test held round two open while all ten pool slots were simultaneously available to other transactions. Tracking and writes also worked before inference resumed.
9. **What if delivery occurs during inference?** A fresh authorized read supplies the final status and `as_of`. Terminal rendering replaces travel estimates with recorded delivery. Revoked credentials or failed SQL reads return errors.
10. **How can you prove it worked?** See the [four hosted traces](SUPPORT.md#hosted-verification) or run `corepack pnpm support:live` with Docker and explicit provider configuration. Compare selected tools and validated claims with the public tool list and synthetic answer. CI simulates the protocol without credentials.

## Phase 7A support questions

1. **Why tools?** They expose named, typed facts with a record of the reads behind each answer.
2. **Who picks the order?** The request supplies the UUID. SQL joins it to the active customer identified by the verified token. Text never chooses a resource.
3. **Can a model override status?** No provider runs today. Status comes directly from the status tool. Future selection must preserve this renderer and its server-controlled facts.
4. **What counts as delayed?** Payment, acceptance, readiness and assignment timestamps start different clocks. Crossing a provisional stage allowance says nothing about an original delivery promise.
5. **What does GPS loss prove?** A stale receipt establishes loss of fresh telemetry. It gives no evidence of the rider's intentions.
6. **How do we avoid invented explanations?** Closed phrases use validated durations, persisted offer outcomes and ETA bounds. Unsupported causes remain unknown.
7. **Why one snapshot?** Assignment, location and history can change between queries. One PostgreSQL statement sees one committed view at one calculation time.
8. **Why keep deterministic answers?** They cover common questions without a provider and form a testable fallback during outages.
9. **How does operations see the same result?** The admin route applies the same classifier to a bounded window, filters matches and reports page counts.
10. **Where does external AI fit?** The hosted path starts after the evidence query releases its connection. The local renderer also handles provider failures.

## Phase 6B ETA questions

1. **What does the customer see before assignment?** Payment pending is unavailable. Subsequent stages combine elapsed acceptance, preparation or dispatch time with baseline pickup allowance and pickup-to-customer travel. Each waiting stage has an explicit cutoff.
2. **What changes at pickup?** The rider-to-restaurant leg and collection time disappear. The calculation uses the fresh rider-to-customer leg and delivery handoff.
3. **Why use a detour factor?** Spheroidal distance measures separation across the Earth. Multiplying by 1.35 approximates the extra path length introduced by streets and turns.
4. **How is recent speed estimated?** Valid point pairs yield metres per second. A 0.35 EMA across accepted pings uses the current row as its bounded cross-instance state.
5. **How does ETA handle GPS jitter?** Movement below ten metres does not train speed. Fifteen-second rounding and publication thresholds suppress small changes in the displayed estimate.
6. **What happens when a rider stops moving?** Fresh GPS without enough recent movement falls to lower confidence with a slower fallback and a growing stall allowance. After 90 seconds the estimate becomes unavailable.
7. **What happens when GPS goes stale?** The server receipt reaches 60 seconds, the shared sweep removes the marker and ETA becomes unavailable. Assignment persists and a new valid ping restores both views.
8. **Why can ETA increase?** A rider can move away, slow down or stall. Each recalculation uses current evidence, so a longer remaining trip can produce a later arrival.
9. **Why does ETA avoid pool exhaustion?** One query projects scalar distances with authorized state for up to 64 order/customer pairs. Each pair's subscribers share one calculation. The ten-second reconciliation handles time-based changes.
10. **How does ETA support batching?** A confirmed route contributes only the remaining prefix through the customer handoff. A second independent assignment lowers confidence.

## Phase 5C reliability questions

1. **What can a green API test miss?** Sequential calls never force two workers to see the same last slot. Hold a profile lock, observe the waiters, then count durable winners and due losers.
2. **Why use database constraints?** Every API and worker shares the same unique indexes and capacity reference. A conflicting insert must wait or fail even across processes.
3. **How does lock order help?** A worker and a canceller both take the order before the request. Neither holds the request while waiting for the other to release that order.
4. **What survives worker death?** PostgreSQL rolls back an uncommitted claim on disconnect. A committed offer keeps its scheduled deadline. Check durable state after an ambiguous commit.
5. **Can 100 successes mean one assignment?** Yes. Active retries acknowledge the same conversion. Count accepted rows per order.
6. **Why reconstruct slot history?** Two overlapping assignments can both finish before the last sample. Compare intervals up to actual resolution, allowing equality at handoff.
7. **What if acceptance waited on a lock?** The first conversion samples database time after the wait. Equality with expiry fails. An active retry can acknowledge the existing assignment later.
8. **Where does full-capacity work go?** The request stays open with a future due time. Delivery releases a slot. A later claim can reuse it. The delay cap bounds scheduling, not total waiting.
9. **What happens to a paid cancellation?** Preserve the receipt and mark refund review, including when settlement arrives late. A READY cancellation also invalidates dispatch and releases occupancy.
10. **What can we claim?** The [audit](RELIABILITY.md) measured specific local races, process failures and two finite workloads. Production throughput, failover and starvation under continuous overload remain unverified.

## Phase 1 interview questions

1. **How do authentication and authorization differ?** Authentication establishes the current actor from verified claims and a database lookup. Authorization evaluates whether that actor can perform the requested action on the resource.
2. **Why do you need ownership checks after JWT verification?** The JWT identifies the caller. The target ID is caller input. The policy compares the authenticated actor ID with the stored owner ID and considers only the explicit role grants for the action.
3. **What happens when an actor is disabled after receiving a token?** Each protected request reads the actor's current state from PostgreSQL. A missing, inactive or role-mismatched actor fails with 401 even if the token still has a valid signature and expiry.
4. **Why use a transaction for evaluator provisioning?** The evaluator expects a usable set of actors. A failure in a profile insert or in signing raises an error before commit, so PostgreSQL rolls back the whole set.
5. **Why are evaluator accounts passwordless?** The hook issues signed, short-lived tokens after preparing actor and profile records. Credential rows and password hashing are needed only for accounts that use login.
6. **How does bulk insert change the workload?** UUIDs are allocated in memory, so foreign keys can be assembled before writing. One actor insert and up to three profile inserts handle the batch independently of actor count within the configured limits.
7. **Why longitude first in PostGIS?** `ST_MakePoint` takes Cartesian X and Y. In WGS 84, X is longitude and Y is latitude. Setting SRID 4326 and using geography lets PostGIS measure and project in meters.
8. **Can actors provisioned by separate calls work together?** Each call generates fresh actor IDs and tags them with a batch UUID. The tag supports provenance, while the authorization policies use role and resource ownership.
9. **How do admins get accounts?** An operator supplies separate local secrets to an explicit seed command. The public API only authenticates existing accounts. Evaluator input supports only customer, restaurant and rider counts.
10. **How do order routes enforce ownership?** The order policies compare the verified principal to the stored customer or restaurant ID. Admin read and cancellation are explicit grants. Rider access requires verified assignment evidence.

## Phase 5B interview questions

1. **Can two riders get the same order?** Every writer locks the order first. A partial unique index also allows only one occupied offer for that order.
2. **What bounds capacity?** Each occupied slot is unique per rider. The profile foreign key fixes its limit and a check bounds the slot number.
3. **Why keep the slot on acceptance?** The rider already holds it. Updating the same row preserves both keys without a release window.
4. **What happens at 30 seconds?** First acceptance fails even if a worker has yet to clear the pending slot.
5. **What if a request waits?** The write samples the database clock after the last lock. The integration test observes a blocked backend on both sides of the deadline using its query start and the database clock.
6. **Why can the rider retry later?** The deadline governs conversion. A committed active assignment remains valid through pickup and can be acknowledged without another write.
7. **What survives restart?** The accepted offer and closed request commit together. A new API reads them and workers skip closed requests.
8. **What frees one slot?** Delivery resolves only the active row for that order and rider. A delayed call cannot touch a different order reusing the slot.
9. **Which operation wins cancellation races?** If acceptance commits first, cancellation may still succeed, retaining acceptance and payment evidence. Pickup first blocks cancellation. Cancellation first prevents both.
10. **Why inspect PostgreSQL?** A hundred HTTP successes can acknowledge one assignment. Check distinct orders, occupied intervals, payment evidence and delivery events to detect duplicates or missing work.

## Phase 5A interview questions

Follow the [transaction sequence and lock table](DISPATCH.md) while explaining the following.

1. **Why can two workers safely poll?** Each locks one order with SKIP LOCKED. Rechecking the request catches a schedule changed since the scan.
2. **What enforces capacity?** A slot is an integer from one to the rider's current capacity. A foreign key ties the upper bound to the profile. Two live rows cannot share the same rider and slot.
3. **Why is discovery advisory?** Movement, deactivation and competing reservations can happen during ranking. After waiting, the worker checks again using a new database snapshot.
4. **Why reserve before acceptance?** Otherwise many orders could promise the same final slot. Acceptance will keep the live key while changing state.
5. **What stops a delayed worker?** The order must still be paid and READY at its recorded version and the request must still be due. The worker holds both locks through commit.
6. **When does expiry free capacity?** Reads stop at the deadline. Cleanup clears the live slot and retains the historical offer. A delayed cleanup can hold capacity longer.
7. **What if the process dies?** Uncommitted changes roll back. A committed offer already has a durable wake-up time.
8. **What if everyone is full?** The order stays queued. Retries back off to eight seconds and include new arrivals.
9. **Why does cancellation avoid deadlock?** Every writer locks order before request. Cancellation only releases capacity and never waits on a second rider.
10. **Why PostgreSQL?** The READY event and job commit together. Transactional claims remove a separate broker acknowledgement and recovery protocol at this scale.

## Phase 4 interview questions

1. **Why one point?** Dispatch needs the latest accepted position. Over a minute 100 active riders can send 1,200 pings, yet there are only 100 live rows. Old MVCC versions still need vacuum.
2. **What happens on simultaneous first pings?** The rider primary key permits one insert. A conflicting writer waits, checks the winning row and updates it only if its ordering key is newer.
3. **Which clock establishes freshness?** PostgreSQL timestamps each write statement. A device clock can help order fixes within the allowed skew window but cannot move the server receipt into the future.
4. **Who marks a rider offline?** Each read compares receipt with database time minus 60 seconds. Equality fails the strict comparison. No timer, cron or restart recovery is required.
5. **What does GiST save?** The bounding box check in `ST_DWithin` narrows the points to inspect. Exact geography checks then reject false positives in metres.
6. **Why is longitude first?** PostGIS constructs a point as X, Y. Longitude is the east-west axis. Reversing Ahmedabad's coordinates can produce a legal point far from the pickup.
7. **What about late GPS fixes?** A timestamp must be in the allowed window and strictly newer than the saved observation or its receipt fallback. Replays return 409. Untimed pings can only be ordered by database arrival.
8. **Can two workers pick the same rider?** Both can discover that rider. Reservations serialize capacity checks and account for occupied slots before committing.
9. **What did EXPLAIN reveal?** The broad search underestimated matches and repeatedly scanned identity tables. Keyed lookups removed that cost on the larger fixtures. Compare the [measured plans](GEOSPATIAL.md) with the 300 m case.
10. **How would the fleet scale?** At five-second intervals 10,000 active riders would generate 2,000 writes/s. That is arithmetic only. Measure sustained WAL, dead tuples, vacuum, pool waits and search latency under load before committing to that size.

## Phase 3 interview questions

1. **Why sign the original bytes?** The MAC authenticates a specific sequence of bytes. Even a final newline contributes to it.
2. **Why avoid JSON.stringify on receipt?** Parsing discards formatting, escapes and number spelling. Serializing the result can change the byte sequence and reject a legitimate signature.
3. **What distinguishes authentication from replay defense?** The MAC establishes integrity and knowledge of the key. The ledger tells us whether we have already applied this event.
4. **Why is the timestamp insufficient?** A captured delivery is valid throughout the tolerance window. A provider can also sign the same event again later.
5. **Why use PostgreSQL?** Separate API processes have independent memory and can restart. A unique index arbitrates competing transactions and survives restarts.
6. **Why two unique keys?** Event uniqueness prevents one receipt from paying multiple orders. Order uniqueness prevents two valid event IDs from paying one order twice.
7. **Why keep PLACED?** A successful charge says nothing about kitchen availability. The owning restaurant makes that decision under the order lock. Only status changes advance history.
8. **Who wins cancellation races?** Both transactions lock the same row first. The second writer sees the first commit and marks refund review. A late receipt records that cancellation came first. No refund is sent.
9. **What if the process dies before commit?** PostgreSQL rolls back the receipt and order update together when the session ends. A retry can claim the same ID.
10. **What if the commit succeeds but the reply is lost?** A freshly authenticated retry with identical business facts receives 409 PAYMENT_EVENT_REPLAYED. No payment, refund or dispatch write repeats. A real provider could require a 2xx acknowledgement instead.

## Phase 2 interview questions

Create an order through Swagger or with the [API examples](API_CONTRACT.md#implemented-order-endpoints). Repeat the request with the same key, then change an item quantity and retry. Show the original response on replay, the conflict for the changed request and the current state through GET. The real PostGIS suite demonstrates paid acceptance, READY, cancellation and failure injection with isolated fixtures.

1. **Why use a state machine?** One policy defines legal steps, terminal states and permissions. Route handling and persistence share those decisions.
2. **Why separate payment and order status?** Financial settlement and fulfillment change independently. A cancelled order can still have a successful charge and an outstanding refund obligation.
3. **Why scope the key by customer?** Different customers can choose the same key independently. The authenticated identity also prevents one customer's key from retrieving another customer's order.
4. **Why is a pre-insert check insufficient?** Two sessions can both observe an absent key. A PostgreSQL unique constraint arbitrates the insert across concurrent sessions and processes.
5. **How do concurrent creates yield one order?** The winning insert reserves its key through commit. Contenders wait for commit or rollback, then replay, conflict or acquire the key after a rollback. The follow-up read uses a fresh Read Committed snapshot.
6. **Why lock transitions?** The decision depends on the current order and payment row. A contender waits and evaluates the new committed state, so duplicate or contradictory events cannot both commit.
7. **How does the READY handoff survive downtime?** It is a PostgreSQL row committed with the READY update and event. A restarted worker can find it and recheck eligibility under the order lock.
8. **How does failed payment block acceptance?** The policy requires `SUCCEEDED` under lock on both restaurant steps. Pending or failed payment returns `PAYMENT_REQUIRED` without a state or event change.
9. **What can support learn from history?** Authorized event history identifies the last committed milestone. The provider can see milestone names. Cancellation text stays private.
10. **What does rollback protect?** A failed write discards related changes in the same transaction. A failed initial event releases the creation key, and a failed dispatch insert restores ACCEPTED with no READY event.

## Questions to practice

**Why split `app.ts` and `server.ts`?** The factory composes routes, logging, errors and database lifecycle. The entry point validates environment variables, binds the port and handles signals. Unit tests inject HTTP requests without binding sockets.

**What does readiness prove?** It opens or reuses a real PostgreSQL session, checks that the PostGIS extension is registered and invokes its library version function. Connection and query timeouts bound the work. Liveness stays independent of dependencies.

**What is guaranteed on shutdown?** Fastify stops accepting requests and permits active handlers to finish. The `onClose` hook then destroys Kysely's pool. The standalone migration process owns and destroys its own pool in a `finally` block.

**Why migrate when the PostGIS image already initializes the extension?** The container initialization prepares first-run development data. The migration records the application prerequisite on every target database and is safe to apply when the extension already exists. The integration test creates a fresh database from `template0` to verify that the migration actually installs it.

**What connects an HTTP error to a log line?** Fastify generates a UUID for each request and includes it in the request logger, response header and error envelope. The log serializers record method, status and short error codes while excluding raw credentials, body data and exception messages.

**How do the remaining features fit?** [Architecture](../ARCHITECTURE.md#planned-system) describes authorized order and payment state, location lookup, the worker, SSE replay and grounded AI support. The [API contract](API_CONTRACT.md) lists decisions that need evaluator confirmation before implementation.
