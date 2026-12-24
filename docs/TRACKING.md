# Order tracking

`GET /api/orders/:id/track` streams order status, payment, assignment, the latest permitted rider position and a stage-aware ETA to the owning customer. The [ETA design and measurements](ETA.md) explain the estimates and reason codes.

## Stream contract

Send `Authorization: Bearer <access_token>` and optionally `Last-Event-ID`. The order UUID is required and the route accepts an empty query string only. The normal JSON error envelope applies until the stream opens.

| HTTP | Condition                                                                |
| ---- | ------------------------------------------------------------------------ |
| 400  | Invalid UUID, query or cursor                                            |
| 401  | Absent, invalid or expired JWT, or inactive account                      |
| 403  | A valid actor other than a customer, including an admin                  |
| 404  | Unknown order or foreign order                                           |
| 429  | Tracking stream limit, with `Retry-After: 5`                             |
| 503  | Tracking is shutting down or cannot load and authorize the initial state |

The 200 response uses `text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-store, no-transform` and `X-Accel-Buffering: no`. A stream starts with `retry: 3000`. JSON events are delimited by a blank line. An ordinary connection starts with a `snapshot`. A resumable connection may receive lifecycle history first. The stream sends `: heartbeat` comments every 15 seconds by default.

```text
id: v1.74abe624-d214-4de2-92b4-a0f005754203.3.snapshot.SUCCEEDED.0.0
event: snapshot
data: {"order_id":"74abe624-d214-4de2-92b4-a0f005754203","status":"READY","sequence":3,"payment_status":"SUCCEEDED","rider_id":null,"location":null,"location_fresh":false,"eta":{"stage":"AWAITING_RIDER","method":"UNAVAILABLE","reason":"DISPATCH_DELAY","confidence":null,"remaining_seconds":null,"lower_seconds":null,"upper_seconds":null,"estimated_arrival_at":null,"updated_at":"2026-12-22T10:30:00.000Z"},"server_time":"2026-12-22T10:30:00.000Z"}

```

Order data frames carry `order_id`. The `eta` frame carries current state and leaves the last cursor in place. Fields are provisional pending evaluator confirmation.

| Event                    | Other data fields                                                                                                                   |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `snapshot`               | `sequence`, `status`, `payment_status`, `rider_id`, `location`, `location_fresh`, `eta`, `server_time`                              |
| `status`                 | `sequence`, `status` and `occurred_at`                                                                                              |
| `payment`                | `payment_status`                                                                                                                    |
| `assignment`             | `rider_id`, which can be null                                                                                                       |
| `location`               | `location` as `{ "lat": 23.0225, "lng": 72.5714, "received_at": "2026-12-22T10:30:00.000Z" }` or null, plus `location_fresh`        |
| `eta`                    | `eta` with stage, availability, heuristic bounds and arrival time.                                                                  |
| `completed`, `cancelled` | `sequence`, terminal `status`, `occurred_at` and terminal `eta`. Clear the marker and assignment immediately.                       |
| `stream_closed`          | `reason` of `token_expired`, `access_revoked`, `order_unavailable`, `unavailable` or `shutdown`. This control event is best-effort. |

An already terminal order returns its final snapshot and ends. Live terminal events end the stream after the terminal frame. Clients should clear live location on any disconnect and stop retrying once they know the order is terminal. Renew authentication after expiry, and stop on access revocation or concealed 404.

## Recovery and ordering

The cursor is `v1.<order_uuid>.<sequence>.<event_identifier>`, up to 160 characters. The order UUID is lowercase. `sequence` is the last durable lifecycle sequence represented by the frame. Lifecycle event identifiers are `status`, including terminal events. Other identifiers are `payment.<payment_status>`, `assignment.<offer_uuid_or_0>`, `location.<offer_uuid_or_0>.<location_revision_or_0>` and `snapshot.<payment_status>.<offer_uuid_or_0>.<location_revision_or_0>`. A fresh location revision is the accepted observation or receipt key in PostgreSQL epoch microseconds. A zero represents unavailable location. It does not represent lifecycle progress. Clients can treat the cursor as opaque.

- Apply replayed lifecycle events in sequence order, then replace displayed state with the snapshot. Update `Last-Event-ID` only after parsing and applying a complete frame. Apply every snapshot as a full reset, even if its cursor repeats. Deduplicate lifecycle frames by order and sequence. Other live changes carry idempotent state patches. Avoid a permanent global deduplication set for location, since the same location availability state can recur.
- An empty cursor requests a current snapshot. Malformed or overlong cursors get 400. A well-formed foreign or future cursor falls back to an authorized current snapshot. An older cursor for the authorized order replays every later stored lifecycle entry in ascending order from the same database snapshot. Terminal reconnects can replay a terminal event before the final snapshot.
- Payment, assignment, GPS and ETA recover from current PostgreSQL state. Replay serves persisted lifecycle history, including actual terminal ETA. Intermediate estimates and GPS points are ephemeral. Several pings can supersede each other between reads. A reconnect can land on any API instance or a restarted process. No process-local sequence or sticky session is required.

## Notification and privacy boundaries

```mermaid
sequenceDiagram
    actor Customer
    participant A as API instance A
    participant DB as PostgreSQL
    participant B as API instance B
    actor Rider
    Customer->>A: GET /api/orders/:id/track with Bearer JWT
    A->>DB: Register LISTEN and load authorized order state
    DB-->>A: History, current assignment and permitted position
    A-->>Customer: SSE snapshot (and replay on resume)
    Rider->>B: POST /api/riders/:id/location
    B->>DB: Conditional location upsert
    DB-->>B: Commit latest valid location
    DB-->>A: Rider UUID wake-up on shared channel
    A->>DB: Batch authoritative reads for watched orders
    A-->>Customer: Location patch when assignment still permits it
```

Migration `0008_tracking` adds transactional triggers for order, assignment, location and actor changes. The channel carries `order`, `rider` or `actor` and a UUID. The triggers use `pg_notify` inside the originating transaction. Rollback and rejected location upserts produce no wake-up. A PostgreSQL notification failure that prevents commit also rolls back the business mutation. Listeners read authorized state and tolerate duplicate or missing wake-ups. [PostgreSQL LISTEN and snapshot ordering](https://www.postgresql.org/docs/17/sql-listen.html) · [Transactional notification delivery](https://www.postgresql.org/docs/17/sql-notify.html)

One SQL statement per batch reads ownership, actor activity, order history, accepted offer and current eligible GPS under one MVCC snapshot. Only a paid READY or PICKED_UP order with an accepted offer can expose the assigned rider's coordinates. Pending and historical offers cannot disclose locations. Each order has its own authorization and payload even when the rider carries two orders. Delivery or cancellation suppresses location at the database join and closes the stream. A newer order or account wake-up observed during an in-flight read invalidates that result before writing. Bytes already sent reflect the authorization and state visible at their database read.

At 60 seconds since the server receipt, a missing point or an inactive rider makes location unavailable. The assignment remains. The API uses the database clock and schedules a fresh read at the known deadline from a shared sweep. A valid later ping restores location. Customer deactivation and changes to order eligibility trigger an authorization refresh. A shared sweep requests revalidation every ten seconds. A failed read or 20 seconds without a successful authorization read closes affected streams. JWT expiry stops data immediately with cleanup on the next 250 ms sweep.

### Shared route changes

Migration `0011_route_tracking` wakes both order IDs for active route insertion, revision, retirement or deletion. The trigger uses the old membership on removal and the new membership on formation. PostgreSQL releases the notifications at commit and can fold identical payloads. Each instance invalidates any in-flight read for the affected order and reads current state. The existing rider wake covers independent assignment changes. Periodic reconciliation recovers a missed notification. A route update can emit an ID-free `eta` even with unchanged GPS and lifecycle. Reconnect uses the current authorized snapshot and the existing v1 cursor.

A customer can see the assigned rider's fresh location and their own estimate, including the optional `shared_delivery` flag. The API projects no partner identity, address, stops, coordinates, items, payment, status or ETA. The rider's live movement can indirectly reveal a stop or a travel pattern. A stop at a partner destination can coincide with a real location fix.

## Bounded execution

- The first admitted tracking request starts one dedicated `LISTEN` client for the API process. It uses the same TLS configuration rules as the pool and reconnects after connection failure with jittered exponential delay starting at 125–250 ms, capped at 5–10 s. Successful registration invalidates in-flight reads and refreshes all watched orders. A shared ten-second reconciliation covers silent outages and missed notifications. The standalone worker uses its ordinary database connection only.
- At most one tracking state query runs per API process at a time. Each batch covers up to 64 distinct order/customer pairs and computes ETA once per pair for all its local streams. A 25 ms window combines wakes, and arrivals during a read mark a bounded set for the next batch. This uses the existing ten-connection pool. An open stream holds no pooled connection.
- Defaults are 512 streams per API and four per actor per API. A rejected admission retains no registry slot. A socket hitting the Node write high-water mark is closed immediately and resumes from the browser's last applied cursor. There is no application write queue. The client may receive a prefix of a frame and should discard it on reconnect.
- Fastify's `preClose` shuts down tracking admission, ends open streams, stops timers and joins any database refresh and listener. Fastify waits for ordinary HTTP requests to finish before closing the shared database. A permanent SSE response requires explicit closure even when idle keep-alive cleanup is enabled.

## Browser and local clients

Native `EventSource` cannot attach arbitrary Authorization headers. Use authenticated `fetch` and read the response body as a stream. Preserve UTF-8 decoder state across chunks and parse blank-line-delimited frames, including multiline `data:` when using a general SSE parser. Pass the last fully processed ID in the next `Last-Event-ID` request and honor `retry` or a server `Retry-After`. Abort the fetch when leaving the page. On reconnect, check the JSON error status before attaching an SSE parser. Keep credentials in headers and follow the application's same-origin policy. Swagger describes the response media type. A streaming fetch client, curl or an SSE-aware HTTP client displays incremental events.

```js
const response = await fetch(`/api/orders/${orderId}/track`, {
  headers: {
    Authorization: `Bearer ${accessToken}`,
    ...(lastEventId ? { 'Last-Event-ID': lastEventId } : {}),
  },
  signal: abortController.signal,
});
if (
  response.ok &&
  response.headers.get('content-type')?.startsWith('text/event-stream')
) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  // Hand chunks to your SSE parser. Retain the last fully applied frame ID.
}
```

PowerShell with a local test token already held in the shell environment

```powershell
curl.exe --no-buffer -H "Authorization: Bearer $env:TOMATO_LOCAL_TOKEN" "http://127.0.0.1:3000/api/orders/$env:TOMATO_ORDER_ID/track"
```

curl in a POSIX shell with exported local test variables

```sh
curl --no-buffer -H "Authorization: Bearer $TOMATO_LOCAL_TOKEN" \
  -H "Last-Event-ID: $TOMATO_LAST_EVENT_ID" \
  "http://127.0.0.1:3000/api/orders/$TOMATO_ORDER_ID/track"
```

## Local production-image verification

Build `docker build -t tomato-live-api:smoke .`, then run `pnpm tracking:bench` or `pnpm tracking:bench 300`. The isolated harness runs two independent API containers, one worker and one disposable PostGIS container. It uses real authenticated HTTP and local test credentials generated per process. It preserves a unique ignored `.tools` summary for each run. The timed workload stays outside normal CI.

The load uses 100 capacity-one riders and a five-second interval between ping waves across 60 seconds. Each subscriber's first snapshot time includes the HTTP connection and authorization. One monotonic clock measures request start, confirmed HTTP response and decoded event arrival, avoiding inter-host clock assumptions. Request start to arrival includes ingestion and is an upper bound on post-commit latency. The confirmation-to-arrival offset can be negative if the SSE reader observes the commit before the HTTP writer's client receives the response. One reader pauses for twelve seconds. PostgreSQL activity is sampled by API container address. The memory values are Docker snapshots and the pool peaks are sampled counts.

### Phase 6A measurements on 22 December 2026 IST

Local Windows Docker Desktop 29.6.2, Linux amd64, Node 24.24.0, PostgreSQL 17.12 and PostGIS 3.7.0. Times are in milliseconds. Each scenario writes a separate timestamped summary.

| Subscribers | Snapshot p50 / p95 / p99 | GPS ping start to SSE p50 / p95 / p99 | GPS HTTP confirmation to SSE p50 / p95 / p99 | Location frames | Lifecycle frames |
| ----------- | ------------------------ | ------------------------------------- | -------------------------------------------- | --------------- | ---------------- |
| 100 / 100   | 143.07 / 180.17 / 188.52 | 41.08 / 69.57 / 119.41                | 22.79 / 46.13 / 104.16                       | 1300 / 1300     | 200 / 200        |
| 300 / 300   | 248.97 / 325.73 / 338.44 | 43.69 / 67.94 / 107.86                | 23.84 / 46.85 / 81.42                        | 3900 / 3900     | 600 / 600        |

The 100-stream run lasted 60.880 seconds and had zero unexpected disconnects or coalesced updates. Pooled API sessions peaked at 20 combined, 11 sampled active, plus two listener sessions. Immediately after terminal events, 15 ordinary sessions were idle and both listeners remained registered. Sampled memory peaked at 84.86 MiB for API A, 110.70 MiB for API B and 149.70 MiB for PostgreSQL. Ordinary read p95/p99 moved from 13.12/18.57 ms before the sustained ping waves to 9.89/19.13 ms during them. The paused client kept up with the buffered frames at this workload. A separate network test forces a backpressured write and verifies disconnect and resume.

The 300-stream rerun lasted 61.007 seconds, also with zero unexpected disconnects or coalesced updates. The two ordinary pools peaked at 20 sessions, with 12 sampled active. Two dedicated listeners served the 300 streams. After terminal EOF, 15 ordinary sessions were idle. Sampled memory peaked at 60.43 MiB for API A, 86.12 MiB for API B and 127.20 MiB for PostgreSQL. Ordinary read p95/p99 was 19.76/21.89 ms before movement and 9.41/21.40 ms during movement. These are local workload observations. Peak memory and pool wait were outside the sampling resolution.

Both runs exercised checkout through delivery across two production APIs and the standalone worker. The 300-stream run also stopped and restarted PostgreSQL while a stream was active. Tracking closed safely during the outage, resumed with persisted state and delivered a new payment event. SIGTERM ended an active stream and the API exited with code 0 in 616 ms. The other API retained one listener and seven idle pool sessions. The restarted API resumed the order from its saved cursor. All isolated containers were removed. The first 300-stream attempt failed the metrics probe after database restart. The rerun reopened the probe on the new Docker port mapping and refreshed the API port after its restart.
