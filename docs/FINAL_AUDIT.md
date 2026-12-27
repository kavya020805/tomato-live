# Final audit

Phase 13B, 27 December 2026 IST. The audit read the source, ran a new workflow over HTTP against the deployed revision on local containers, repeated the G2 and both 300-order workloads, and made read-only checks of the public site. **Nothing was deployed. No production data was created or changed. No hosted model was called.**

A verdict of PASS means that this audit saw the code and a run or test that exercises it. It is not a proof of correctness.

## Verdict

**Ready to submit.** All mandatory milestones, both additional targets and all three bonus features are implemented and public, and this audit found no blocker. One weakness in the G2 evidence was corrected. The open points are assumptions about the contract and the risks of a single server.

The organizer's original brief is not in the repository and was not available to this audit. Requirements come from [the transcription](REQUIREMENTS.md) made on the first day. That transcription says itself that schemas, money units, cancellation rules and several status codes were not specified. Items marked **clarification** depend on answers that only the organizer has.

## Mandatory requirements

| ID                     | Implementation                                                                                                                                                                                 | Automated tests                                              | Run evidence in this audit                                                                                       | Limits                                                                    | Verdict             |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------- |
| M1 Identity and access | [auth.ts](../apps/api/src/identity/auth.ts) `authenticate`, `requireRoles`, `requireOwner`, [policy.ts](../apps/api/src/orders/policy.ts)                                                      | `identity.test.ts`, `orders.test.ts`                         | Missing, forged and role-changed tokens 401. Foreign actor 403. Foreign order 404. Admin routes refuse customers | Provisioning returns no admin, and production has none                    | PASS                |
| M2 Orders              | [service.ts](../apps/api/src/orders/service.ts) `createOrder`, `transitionOrder`                                                                                                               | `orders.test.ts`, `order-policy.test.ts`                     | 40 concurrent creations on two APIs made one order. The order read back had `id`, `status` and `total`           | Field names, paise and status codes are assumptions                       | PASS, clarification |
| M3 Location            | [service.ts](../apps/api/src/location/service.ts) `recordLocation`, [reserve.ts](../apps/api/src/dispatch/reserve.ts) `candidateQuery`                                                         | `location.test.ts`, `dispatch.test.ts`                       | The closer of two riders got the offer. No new offer or acceptance after 60 s of silence                         | One current point per rider, no history                                   | PASS                |
| M4 Dispatch            | [worker.ts](../apps/api/src/dispatch/worker.ts), [process.ts](../apps/api/src/dispatch/process.ts) `processOne`, [accept.ts](../apps/api/src/dispatch/accept.ts) `acceptOffer`                 | `dispatch.test.ts`, `assignments.test.ts`                    | Real 30 s expiry and rotation, 40 concurrent acceptances with one assignment, killed worker recovered            | Polling at 250 ms, one database                                           | PASS                |
| M5 Tracking and ETA    | [gateway.ts](../apps/api/src/tracking/gateway.ts), [state.ts](../apps/api/src/tracking/state.ts), [estimate.ts](../apps/api/src/eta/estimate.ts)                                               | `tracking.test.ts`, `eta.test.ts`                            | Movement written to one API arrived through the other. Resume by cursor, closure at delivery and at token expiry | The stream needs a bearer header, so a plain `EventSource` cannot open it | PASS, clarification |
| M6 Payment             | [signature.ts](../apps/api/src/payments/signature.ts) `verifySignature`, [service.ts](../apps/api/src/payments/service.ts) `settlePayment`                                                     | `payments.test.ts`, `signature.test.ts`, `webhook.test.ts`   | Forged, altered, stale and future signatures 401. 30 concurrent events settled once                              | An identical replay returns 409, not 200                                  | PASS, clarification |
| M7 AI support          | [inference.ts](../apps/api/src/support/inference.ts), [groq.ts](../apps/api/src/support/groq.ts), [tools.ts](../apps/api/src/support/tools.ts), [answer.ts](../apps/api/src/support/answer.ts) | `inference.test.ts`, `support.test.ts` with offline fixtures | Local rules only. The latest hosted answer is from [Phase 13A](../PROGRESS.md)                                   | Few hosted samples. Tool names are ours                                   | PASS, clarification |

All seven are in the public release `a469a4f`.

## Additional targets

| ID                              | Evidence                                                                                                                | Limits                                                                                                                    | Verdict                              |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| G1 Dispatch race tests          | `dispatch.test.ts` and `assignments.test.ts` use real PostgreSQL and separate pools. This audit added races over HTTP   | Tests sample interleavings. They do not cover all of them                                                                 | PASS                                 |
| G2 Simulator                    | [New run](COMPETITION_RESULTS.md#g2) with 200 of 200 delivered and 100 of 100 riders moving                             | See [G2](#g1-and-g2)                                                                                                      | PASS after correction                |
| B1 Batching                     | [planner.ts](../apps/api/src/batching/planner.ts) `plan`. Four-stop shared route, private to the rider                  | The [benchmark](BATCHING_BENCHMARK.md) shows no shorter travel than a nearest-stop rider: +1.99% and −0.10%               | PASS as a feature, benefit not shown |
| B2 Surge                        | [policy.ts](../apps/api/src/surge/policy.ts) `aggregate`, [claim.ts](../apps/api/src/dispatch/claim.ts) `priorityQuery` | It only reorders waiting orders. [Hot p95 waits fell by about 3 s](SURGE.md#results), older orders waited 5 to 7 s longer | PASS, trade-off stated               |
| B3 Rate limits                  | [store.ts](../apps/api/src/rate-limit/store.ts) `consume`. Allowance shared by two APIs in this audit                   | Limits are our choice                                                                                                     | PASS                                 |
| Product                         | Three public views, [accessibility and size checks](FRONTEND.md)                                                        | Chromium only. No real phone or screen reader                                                                             | PASS                                 |
| Engineering                     | Docker, CI, probes, structured logs, graceful stop, backups on the host                                                 | No license file. Backups are on the same host                                                                             | PASS                                 |
| 50,000 orders per day           | 0.58 orders per second on average. The workload submits 2.5 per second                                                  | No full day was run, and no load ran on production                                                                        | UNVERIFIED                           |
| Repository rules                | Created 21 December 12:59 IST, first commit 13:11 IST, commits on seven days                                            |                                                                                                                           | PASS                                 |
| Available until 31 January 2027 | Site, probes and certificate are healthy today                                                                          | Depends on one server, renewals and the account                                                                           | UNVERIFIED                           |

## Evaluator compatibility

The served OpenAPI document contains all official routes. Protected routes declare bearer security, and the webhook and provisioning declare none. The contract, README and runtime agree. These assumptions could still break an automated client:

| Assumption                                                                                                                      | What a client would see                                                                                | Action                |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------- |
| Money is integer paise in INR                                                                                                   | A decimal total returns 400                                                                            | Clarification         |
| Order bodies are closed: `restaurant_id`, `items` of `name`, `quantity`, `unit_price`, or `total`, optional `delivery_location` | Any other field returns 400                                                                            | Clarification         |
| `Idempotency-Key` is required                                                                                                   | Without it creation returns 400                                                                        | Clarification         |
| Creation returns 201 and an equivalent retry 200, with the original body                                                        | A client that expects 201 twice fails                                                                  | Documented            |
| Accepting an offer returns the assignment: `offer_id`, `order_id`, `rider_id`, and `status` `ACCEPTED`                          | A client that expects an order with `id` and `total` fails. The order itself stays READY               | Clarification         |
| An identical webhook replay returns 409 `PAYMENT_EVENT_REPLAYED`                                                                | A client that expects 200 fails, although the state is right                                           | Clarification         |
| Tracking needs `Authorization`                                                                                                  | A native `EventSource` gets 401                                                                        | Clarification         |
| Tokens last one hour                                                                                                            | A longer session gets 401                                                                              | Provision again       |
| One customer may create 30 orders a minute after a burst of 100                                                                 | 300 orders from a single customer in two minutes would meet 429. The brief's example has 300 customers | Documented            |
| Restaurants are placed at random within 1 km of `near`                                                                          | No route returns their position. A rider within 2 km of `near` is always inside the 3 km search radius | Send riders to `near` |
| Riders need a fresh position before an offer                                                                                    | Without a ping there is no offer                                                                       | Documented            |

None of these was changed. The contract is provisional on purpose, and a guess today could break a client that works.

No hidden manual step was needed for the order flow. Two things cannot be obtained through the public API: an admin account, and the pickup position of a restaurant. The pickup position appears only in the stops of a confirmed shared route.

## Correctness review

| Rule                                   | Protected by                                                                                | Tested by                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------- |
| One order per checkout                 | Primary key on customer and key, one transaction                                            | Races on two pools and two APIs  |
| One settlement per order and per event | Order row lock and unique keys                                                              | 30 mixed events at once          |
| Payment and cancellation               | Same order lock. Late money sets `refund_required`                                          | 20 races, every pair consistent  |
| Acceptance, cancellation and expiry    | Order lock first, then the database clock after the wait                                    | 12 races, real expiry            |
| One live offer per order               | Unique partial index `dispatch_live_order`                                                  | G2 reconciliation                |
| Capacity                               | Unique partial index `dispatch_live_slot` and `slot <= slot_limit`                          | G2 reconciliation                |
| Exactly 30 s                           | `expires_at = created_at + 30 s` is a table constraint. Acceptance needs `now < expires_at` | Open 0.9 s before, refused after |
| Exactly 60 s                           | `received_at > now - 60 s` for discovery, reservation and acceptance                        | Both sides of the boundary       |
| Crash recovery                         | Claim, offer and retry time commit together. A dead worker's lock disappears                | Worker killed with queued orders |

Writers lock in one order: order, dispatch request, rider profile, then shared locks on account and position, then the offer. Batching never locks the partner's order. The review found no cycle, but this is reading, not a proof. No transaction stays open during inference or an SSE stream.

An acceptance whose assignment is already committed returns from one snapshot before any lock. It checks the same rider, order and offer, so it cannot assign anything new.

## Tracking and estimates

- Notifications carry only IDs. Each gateway rereads the database in one snapshot that checks the customer, the order and the assignment together. A 10 second reconciliation covers lost notifications.
- Streams close at delivery, cancellation, token expiry and revoked access, and when a client reads too slowly. Without a successful read for 20 seconds they close as well.
- A position is sent only for an active assignment and only while it is fresh. The partner's order never appears in a shared estimate. A customer who sees the rider pause may still guess that another stop exists.
- [Local measurements](TRACKING.md) cover 100 riders reporting every five seconds and 300 streams on two APIs. G2 repeated 200 streams. **None of this was measured on production**, where only single deliveries ran.

## Hosted support

The model selects tools and claim categories. It never writes the answer. Tool calls are validated as a complete batch, the facts are read again after inference, and fixed sentences are filled from them. Unknown words, numbers and addresses stop a question from leaving the server. No database connection is held while waiting.

> Phase 13C adds [shared request budgets](SUPPORT.md#request-budgets) and optional hosted answers in demonstrations. It is not deployed. The text below describes the public release.

**Spending has no total limit.** One actor is limited to ten questions a minute, and one API process to four at a time with a 7 second deadline. Anyone can create more actors, so somebody could keep those four places busy. The provider account's own quota is the only total.

This audit considered a shared daily budget with local answers after it is used up. It is the right design, but it needs a migration, new settings and a production release on submission day. The free and immediate protection is a spend limit in the provider console. Demonstrations never reach the provider.

## G1 and G2

**Races.** The integration suite uses real PostgreSQL and separate pools. This audit repeated the important races over HTTP against two API processes with its own script.

**Moving riders.** G2 asks for "100 moving riders". The run recorded on 26 December had 100 reporting riders and 99 moving ones. Trying other seeds until one fits would have been cherry-picking, so the behaviour was changed instead: in the `g2` profile a rider without work patrols within 200 m of home, as a waiting courier may do. In the new run all 100 moved, and the least active one covered 5.2 km. Two of them never got an order. Both runs are [kept side by side](COMPETITION_RESULTS.md#g2).

| Orders at 120 s    | G2, 200 orders | 300 orders in 120 s | Accelerated, 300 orders |
| ------------------ | -------------: | ------------------: | ----------------------: |
| Submitted and paid |            200 |                 300 |                     300 |
| Assigned           |            200 |                 205 |                     300 |
| Picked up          |            129 |                 103 |                     300 |
| Delivered          |             10 |               **6** |                     300 |
| Last delivery      |          474 s |               897 s |                 107.8 s |

The 300 orders were submitted within 120 seconds. **They were not delivered within 120 seconds.** If the organizer means that, only the accelerated run with short synthetic trips does it. All three runs are from today and use the same application source as the public version. The run of 26 December had 6 orders delivered at 120 seconds and the last one at 801 seconds.

The documented command ran as written. The simulator uses the public API, a real worker, signed payments, GPS, acceptance, pickup and delivery. Separate SQL then checks 28 rules, all of them zero. The only direct writes are the seeded restaurant positions and the admin account.

## Production, read only

| Check                                  | Result                                                                                                                                                               |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/`, `/demo`, `/operations`            | 200, web client                                                                                                                                                      |
| `/docs`, `/docs/json`                  | 200, 23 operations                                                                                                                                                   |
| `/health`, `/ready`                    | 200                                                                                                                                                                  |
| Unknown paths, `/.env`, `/.git/config` | JSON 404                                                                                                                                                             |
| `http://`                              | 308 to HTTPS                                                                                                                                                         |
| Protected routes without a token       | 401 in the standard envelope                                                                                                                                         |
| Certificate                            | Trusted, IP in the SAN, valid to 2 January 2027 15:28 UTC. The first one was issued on 23 December and this one on 26 December, so automatic renewal has worked once |
| Monitor script                         | Pass. All 20 hosted runs in the public history succeeded                                                                                                             |

GitHub starts the monitor only every three to seven hours. An outage could stay unnoticed for that long.

## Findings

| ID  | Level | Finding                                                                                                                             | Correction                                                                    | Release                               | Before submission |
| --- | ----- | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------- | ----------------- |
| F1  | P1    | The recorded G2 run had 99 moving riders. G2 asks for 100                                                                           | Fixed in `9a99813`, with tests and a new run                                  | No, the simulator is not in the image | Done              |
| F2  | P2    | Hosted support has no total spending limit                                                                                          | Set a provider spend limit. A shared budget can follow                        | No for the limit                      | Recommended       |
| F3  | P2    | An identical payment replay returns 409                                                                                             | Ask the organizer                                                             | Only if the answer differs            | No                |
| F4  | P2    | Closed schemas, paise and the required key are assumptions                                                                          | Ask the organizer                                                             | Only if the answer differs            | No                |
| F5  | P2    | Tracking cannot be opened with a native `EventSource`                                                                               | Ask the organizer                                                             | Only if the answer differs            | No                |
| F6  | P2    | No admin on production, and provisioning cannot create one                                                                          | Say so in the submission. Show admin views locally or by request              | No                                    | Mention it        |
| F7  | P2    | One server, backups on the same host, reboot pending                                                                                | Copy one backup elsewhere. Plan the reboot with the owner present             | No                                    | No                |
| F8  | P2    | The schedule of the monitor is unreliable                                                                                           | Free external uptime check on `/ready`                                        | No                                    | Recommended       |
| F9  | P2    | Public provisioning can create up to 30,000 synthetic actors a minute from one address, and one address can take all 20 demo places | Watch disk use. Limits are in place but generous                              | No                                    | No                |
| F10 | P2    | The public demo answers support questions by fixed rules and says so. A judge who sees only the demo sees no model                  | Point to the evaluator route for hosted answers                               | No                                    | Mention it        |
| F11 | P2    | An acceptance race can return 500 when the database has almost no CPU (0.06 of a core)                                              | Known. The stored result stays correct                                        | No                                    | No                |
| F12 | P3    | A client cannot read where a restaurant is, so a rider with a single order is not told where to collect it                          | Add pickup and delivery points to the rider's route answer in a later version | Yes                                   | No                |
| F13 | P3    | The deployment guide still described the old redirect at `/`                                                                        | Fixed                                                                         | No                                    | Done              |
| F14 | P3    | No license file                                                                                                                     | The owner's choice                                                            | No                                    | No                |

No P0 was found. Reproduction for F1: the recorded run `20261226t133113-78e0df43` reports `moved: 99`. For F3 to F6: the requests in the compatibility table.

## Performance and scale

- 50,000 orders a day is 0.58 per second on average. The competition workload submits 2.5 per second for two minutes, and a hundred riders add 20 positions per second.
- Each process has ten pooled connections, plus one listener for tracking. The public server runs one API with its worker inside.
- Open work is found through partial indexes, so finished orders do not slow the queue. Positions keep one row per rider. Expired limits are deleted.
- **Orders, events, payments and offers are never deleted.** Storage grows with every order, and there is no archive or partitioning. Growth per order was not measured.
- Not shown: a whole day of traffic, load on the public server, more than one server, or failover.

## Recommended for the submission form

| Field       | Value                                        |
| ----------- | -------------------------------------------- |
| Repository  | <https://github.com/kavya020805/tomato-live> |
| Application | <https://13.200.89.70>                       |
| Live demo   | <https://13.200.89.70/demo>                  |
| API base    | `https://13.200.89.70`                       |
| Swagger     | <https://13.200.89.70/docs>                  |
| OpenAPI     | <https://13.200.89.70/docs/json>             |

Best six screenshots from the Phase 13A set, in this order: `simulation-active`, `simulation-shared-route`, `demo-customer-on-the-way`, `demo-rider-offer`, `demo-support`, `operations-overview`. The last one was taken with the temporary admin account.

## Interview preparation

The code was written with Codex and Claude Code under the owner's direction. The [usage log](AI_USAGE.md) says who did what. Say that plainly, and use these answers to check your own understanding of the code, not as a script.

### 1. How do you stop two workers from giving one order to two riders?

- **Why asked:** Tests whether safety depends on luck or on the database.
- **Answer:** A worker claims one due order with `FOR UPDATE SKIP LOCKED`, so another worker takes a different one. The offer is written in the same transaction. A unique partial index allows one live offer per order, even if the code were wrong.
- **Code:** [dispatch/claim.ts](../apps/api/src/dispatch/claim.ts) `claim`
- **Follow-up:** What happens if a worker dies while it holds the lock?
- **Limit:** The rollback is automatic, but the order waits until the connection is gone.

### 2. Why READ COMMITTED and not SERIALIZABLE?

- **Why asked:** Checks that the isolation level was chosen on purpose.
- **Answer:** Each write locks the order row first and then reads the state again. That gives the needed order of events without retry loops for serialization failures.
- **Code:** [orders/service.ts](../apps/api/src/orders/service.ts) `transitionOrder`
- **Follow-up:** Which anomaly could remain?
- **Limit:** Every new writer must follow the same lock order. The database does not enforce that rule.

### 3. Why is the queue in PostgreSQL and not in Redis or Kafka?

- **Why asked:** Looks for judgement about extra infrastructure.
- **Answer:** READY and the dispatch request commit together, so no message can be lost between two systems. The load is a few orders per second.
- **Code:** [dispatch/worker.ts](../apps/api/src/dispatch/worker.ts) `startWorker`
- **Follow-up:** When would you change it?
- **Limit:** Polling adds up to 250 ms and constant small queries. A much larger volume or many consumers would justify a broker.

### 4. How is the nearest rider found?

- **Why asked:** Tests knowledge of spatial indexes.
- **Answer:** `ST_DWithin` on a `geography` column uses a GiST index to limit the search to the radius. Eligible riders are then sorted by exact distance.
- **Code:** [dispatch/reserve.ts](../apps/api/src/dispatch/reserve.ts) `candidateQuery`
- **Follow-up:** Why check the rider again afterwards?
- **Limit:** Straight-line distance is not road distance. A wide radius reads many candidates.

### 5. How do you keep a rider within capacity?

- **Why asked:** Capacity bugs appear only under concurrency.
- **Answer:** Each offer takes a numbered slot. A unique partial index covers rider and slot while the offer is live, and a check keeps the slot number within the capacity.
- **Code:** [dispatch/reserve.ts](../apps/api/src/dispatch/reserve.ts) `reserve`
- **Follow-up:** When is the slot released?
- **Limit:** A pending offer also uses a slot, so a rider who ignores offers blocks one for 30 seconds.

### 6. What prevents deadlocks?

- **Why asked:** Several rows are locked in one transaction.
- **Answer:** All writers lock in one order: order, request, rider profile, account and position, offer. Batching reads the partner order without locking it.
- **Code:** [dispatch/accept.ts](../apps/api/src/dispatch/accept.ts) `acceptOffer`
- **Follow-up:** How would you detect one?
- **Limit:** The order is a convention checked by review and tests. It is not proven.

### 7. What if an offer is accepted at the moment it expires?

- **Why asked:** The boundary is part of the requirement.
- **Answer:** The decision uses the database clock after all locks are held, and needs `now < expires_at`. Waiting for a lock therefore counts against the rider.
- **Code:** [dispatch/accept.ts](../apps/api/src/dispatch/accept.ts) `acceptOffer`
- **Follow-up:** Why not use the clock of the API?
- **Limit:** A rider who tapped in time can still lose if the request waits too long.

### 8. How is order creation idempotent?

- **Why asked:** Mobile clients retry.
- **Answer:** The customer and key are inserted first with `ON CONFLICT DO NOTHING`. A second request waits for the first, compares a digest of the content, and returns the original order or a conflict.
- **Code:** [orders/service.ts](../apps/api/src/orders/service.ts) `createOrder`
- **Follow-up:** Is the order of JSON fields important?
- **Limit:** Keys are kept with the order and never expire.

### 9. How do you know that a payment event is genuine?

- **Why asked:** A payment route is public.
- **Answer:** HMAC-SHA256 covers the timestamp, a dot and the original bytes. The comparison is timing-safe, and the timestamp must be within 300 seconds.
- **Code:** [payments/signature.ts](../apps/api/src/payments/signature.ts) `verifySignature`
- **Follow-up:** Why not sign the parsed JSON?
- **Limit:** Anyone who has the shared secret can sign. Rotation needs a restart.

### 10. What if the same payment arrives twice, or after a cancellation?

- **Why asked:** Tests money handling.
- **Answer:** The order row is locked and event IDs are unique, so only one event settles. Money for a cancelled order is recorded and marks it for a refund.
- **Code:** [payments/service.ts](../apps/api/src/payments/service.ts) `settlePayment`
- **Follow-up:** Why 409 for a replay?
- **Limit:** No refund is executed. A real provider may prefer 200 for a replay.

### 11. Why Server-Sent Events and not WebSockets?

- **Why asked:** Checks that the simplest fitting tool was used.
- **Answer:** Tracking goes in one direction. SSE is plain HTTP with event IDs for resuming, and it passes through Nginx without a special protocol.
- **Code:** [tracking/gateway.ts](../apps/api/src/tracking/gateway.ts) `TrackingGateway`
- **Follow-up:** How does a browser send the token?
- **Limit:** `EventSource` cannot send a header, so clients need `fetch` and a small parser.

### 12. How does an update reach a customer on another API?

- **Why asked:** Tests the design for more than one process.
- **Answer:** A trigger sends an ID with `NOTIFY` at commit. Every API listens and rereads the authorized state from the database.
- **Code:** [tracking/listener.ts](../apps/api/src/tracking/listener.ts) `startTrackingListener`
- **Follow-up:** What if a notification is lost?
- **Limit:** A 10 second reconciliation repairs it, so a lost wake-up can delay an update by that long.

### 13. How does a customer reconnect without missing a step?

- **Why asked:** Mobile networks drop.
- **Answer:** `Last-Event-ID` holds the order and lifecycle sequence. The server replays later steps from the history and then sends a snapshot.
- **Code:** [tracking/events.ts](../apps/api/src/tracking/events.ts) `parseCursor`
- **Follow-up:** Are old positions replayed?
- **Limit:** No. Only the current position is stored.

### 14. How is the arrival time calculated?

- **Why asked:** Looks for honest modelling.
- **Answer:** Distance times a detour factor, divided by recent or default speed, plus fixed service times. It is shown with a range and a confidence.
- **Code:** [eta/estimate.ts](../apps/api/src/eta/estimate.ts) `estimateDelivery`
- **Follow-up:** What happens when GPS stops?
- **Limit:** There are no roads or traffic. The allowances are assumptions and not learned from data.

### 15. When is a rider offline?

- **Why asked:** A precise requirement.
- **Answer:** When the last position is 60 seconds old or older by the database clock. The query decides it at read time, so no job has to mark riders offline.
- **Code:** [location/search.ts](../apps/api/src/location/search.ts) `onlineRider`
- **Follow-up:** Does an accepted order get reassigned then?
- **Limit:** No. The rider keeps it, and an operator must act.

### 16. How does batching decide?

- **Why asked:** Bonus feature with a trade-off.
- **Answer:** It compares all legal sequences for two orders. A shared route needs close pickups, limits on extra delay for both customers and a minimum saving.
- **Code:** [batching/planner.ts](../apps/api/src/batching/planner.ts) `plan`
- **Follow-up:** Did it save distance?
- **Limit:** Only two orders. The benchmark showed no gain over a rider who goes to the nearest stop.

### 17. What does surge do?

- **Why asked:** Checks that the claim matches the code.
- **Answer:** It compares waiting orders with free slots near each zone. Orders in busy zones get up to 30 seconds of priority. Prices and pay do not change.
- **Code:** [surge/policy.ts](../apps/api/src/surge/policy.ts) `aggregate`
- **Follow-up:** Can a quiet zone starve?
- **Limit:** Age limits the advantage. Tests showed shorter waits in hot zones and longer waits for some older orders.

### 18. How does the rate limit work across servers?

- **Why asked:** A counter in memory would fail here.
- **Answer:** One timestamp per caller and policy is updated by a conditional upsert. The row lock makes concurrent requests wait for each other.
- **Code:** [rate-limit/store.ts](../apps/api/src/rate-limit/store.ts) `consume`
- **Follow-up:** What happens if PostgreSQL crashes?
- **Limit:** The table is unlogged, so all allowances start again. Every limited request costs a write.

### 19. How do you stop the AI from inventing facts?

- **Why asked:** The main risk of AI support.
- **Answer:** The model picks tools and claim categories from a fixed list. The server validates them, reads the facts again and writes the sentences.
- **Code:** [support/plan.ts](../apps/api/src/support/plan.ts) `validatePlan`
- **Follow-up:** Is this still real tool calling?
- **Limit:** Answers sound less natural, and unusual questions get a general reply.

### 20. What if the model is slow or unavailable?

- **Why asked:** Tests degradation.
- **Answer:** A 7 second deadline covers both calls. After a failure the same facts are answered by local rules, and a cooldown avoids repeated failures.
- **Code:** [support/inference.ts](../apps/api/src/support/inference.ts) `createInference`
- **Follow-up:** What limits the cost?
- **Limit:** Limits are per actor and per process. There is no total budget.

### 21. What personal data reaches the model?

- **Why asked:** Privacy requirement.
- **Answer:** A question passes only if every word is in a fixed vocabulary. Tools return states and minutes, without IDs, coordinates or addresses.
- **Code:** [support/inference.ts](../apps/api/src/support/inference.ts) `safeQuestion`
- **Follow-up:** What happens to other questions?
- **Limit:** They never reach the model and get a rule-based answer.

### 22. Can this handle 50,000 orders a day?

- **Why asked:** Tests the difference between design and evidence.
- **Answer:** That is 0.58 per second on average. Local runs submitted 2.5 per second with 100 riders, and queue reads use partial indexes.
- **Code:** [db/database.ts](../apps/api/src/db/database.ts) `openDatabase`
- **Follow-up:** Where is the first bottleneck?
- **Limit:** No full day was measured, nothing was load-tested on production, and history is never removed.

### 23. How do you deploy and go back?

- **Why asked:** Operations count in the assessment.
- **Answer:** Images are tagged by commit. Migrations only add, so the previous image also works on the new schema. A backup is restored for testing before a release.
- **Code:** [db/migrate.ts](../apps/api/src/db/migrate.ts)
- **Follow-up:** What if the server is lost?
- **Limit:** There is one server, and backups are on it. Recovery would lose data.

### 24. How realistic is the simulator?

- **Why asked:** Prevents overclaiming.
- **Answer:** It uses real HTTP, signatures, workers and deadlines, then checks the history with separate SQL. Travel is a straight line at 4x speed.
- **Code:** [simulator/run.ts](../apps/api/scripts/simulator/run.ts) `simulate`
- **Follow-up:** Were 300 orders delivered in 120 seconds?
- **Limit:** No. All were submitted. In the current run 6 were delivered by then, and the last came at 897 seconds. Only the accelerated short-trip run finished in time, after 108 seconds.

### 25. What did AI write, and how did you check it?

- **Why asked:** The assessment includes understanding of the code.
- **Answer:** AI tools wrote most of the implementation and documents under given scope and rules. Checks were tests, races, simulations and reviews. The usage log records each phase.
- **Code:** [docs/AI_USAGE.md](AI_USAGE.md)
- **Follow-up:** Explain one part without notes.
- **Limit:** Only you can answer this. Practise `processOne`, `acceptOffer`, `settlePayment` and `transitionOrder` first.
