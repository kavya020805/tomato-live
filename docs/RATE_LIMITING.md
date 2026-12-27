# Distributed rate limiting

Phase 10 stores request allowances in PostgreSQL so that every API instance enforces the same limits. `RATE_LIMIT_ENABLED` defaults to `false`. It is on in the public release since 27 December 2026, with [one trusted proxy address](DEPLOYMENT.md#phase-13a-release).

## Threat model

| Threat                                                               | Protection                                                                                                                                              |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One account floods expensive reads, checkout or support              | An allowance per verified actor and endpoint group. Other actors behind the same address are unaffected.                                                |
| Password guessing and Argon2id exhaustion                            | An allowance per client address, charged before hashing, plus the existing cap of four concurrent logins per process.                                   |
| Spreading calls over instances, or waiting for a restart             | One shared row decides for every process.                                                                                                               |
| Parallel requests racing for the last slot                           | A conditional write under a row lock.                                                                                                                   |
| Forged `X-Forwarded-For`                                             | Forwarded addresses count only when the connecting peer is a configured proxy.                                                                          |
| Filling the store with new subjects                                  | Only verified actors and client addresses create rows, one per policy. Failed authentication creates none. Expired rows are removed in bounded batches. |
| Volumetric or network-layer attacks, or many addresses acting as one | Out of scope. Each rejection still costs a request, authentication and a query. That protection belongs in front of the application.                    |

## Algorithm

The limiter uses the generic cell rate algorithm (GCRA). It gives token bucket behaviour while storing one timestamp per subject.

| Candidate              | Decision                                                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Fixed window           | Rejected. A caller can spend two full allowances on either side of a window boundary.                                                      |
| Sliding-window counter | Rejected. It estimates the previous window's distribution, needs two counters and cannot give an exact retry time.                         |
| Token bucket           | Equivalent limits, but it stores a fractional balance and a refill time that must change together. That invites rounding differences.      |
| Sliding log            | Rejected. It keeps every request, so storage grows with traffic.                                                                           |
| **GCRA**               | Chosen. One timestamp, exact boundary, exact retry time, no refill job. An idle subject is equivalent to a missing row, so expiry is safe. |

For a policy of `N` requests per minute and burst `B`, working in integer microseconds to match PostgreSQL timestamps:

```text
T       = 60,000,000 / N           time earned back by one request
horizon = (B - 1) × T              largest backlog that still leaves room for one request
backlog = tat - now                tat is the theoretical arrival time

admit when   backlog <= horizon
then         tat = max(tat, now) + T
retry after  ceil((backlog - horizon) / 1 second), at least 1
remaining    floor((B × T - backlog) / T) after an admitted request
```

`N` must divide 60,000,000 exactly, so `T` is never rounded. In any period of length `L`, a subject can be admitted at most `B + floor(L / T)` times.

With support at 10 per minute and burst 10, `T` is 6 seconds. Ten immediate questions are admitted. The eleventh is refused with a wait of up to 6 seconds. After 6 seconds one more is admitted, and after a quiet minute all ten are available again.

[`policy.ts`](../apps/api/src/rate-limit/policy.ts) holds this arithmetic as pure functions. Seeded unit tests check the bound over random arrivals. An integration test compares the SQL with the same model on both sides of the boundary.

## Atomic shared state

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API 1
    participant B as API 2
    participant P as PostgreSQL
    C->>A: request
    C->>B: request, same actor
    A->>P: conditional upsert
    B->>P: conditional upsert
    Note over P: The second write waits for the row lock,<br/>then evaluates the first writer's result
    P-->>A: row returned
    A-->>C: handler response
    P-->>B: no row
    B->>P: read backlog
    B-->>C: 429 with Retry-After
```

```sql
INSERT INTO rate_limits AS r (policy, subject, tat)
VALUES ($policy, $subject, statement_timestamp() + $T)
ON CONFLICT (policy, subject) DO UPDATE
  SET tat = greatest(r.tat, statement_timestamp()) + $T
  WHERE r.tat <= statement_timestamp() + $horizon
RETURNING r.tat - statement_timestamp();
```

- The primary key turns simultaneous first requests into one insert and a queue of updates. Each waiter evaluates the condition against the latest committed row, so a stale read cannot admit an extra request.
- A returned row means admitted. No row means rejected, and nothing was written. A second read supplies the wait. If the allowance recovered between the two statements, the client is told one second.
- PostgreSQL supplies the time. API host clocks play no part.
- Each statement commits on its own, before the handler starts. No lock or pooled connection is held during a handler, an inference call or an SSE stream.

Migration [`0012_rate_limits`](../apps/api/src/db/0012-rate-limits.ts) creates one table:

| Column              | Purpose                                                       |
| ------------------- | ------------------------------------------------------------- |
| `policy`, `subject` | Composite primary key. The subject is a 16-byte keyed digest. |
| `tat`               | Theoretical arrival time.                                     |
| `tat_hour`          | Generated hour of `tat`, indexed for cleanup.                 |

The table is `UNLOGGED`. Requests do not wait for a WAL flush. State survives API restarts and a clean PostgreSQL restart. After a PostgreSQL crash the table is emptied and every subject starts with a full burst. Unlogged tables are also absent from physical replicas. This is acceptable for admission counters and would not be for orders. The hour column changes rarely, so most updates avoid index writes (HOT updates).

## Policies

Limits are provisional and live in one table in `policy.ts`. Each policy has its own allowance. There is no global limit.

| Policy         | Routes                                      | Per minute | Burst | Subject | Reason for the burst                                               |
| -------------- | ------------------------------------------- | ---------- | ----- | ------- | ------------------------------------------------------------------ |
| `login`        | `POST /api/auth/login`                      | 10         | 10    | Address | Matches the previous local limit.                                  |
| `provision`    | `POST /api/eval/actors`                     | 30         | 30    | Address | One call creates all 410 actors. Leaves room for repeated runs.    |
| `identity`     | `GET /api/auth/me`, `GET /api/actors/:id`   | 240        | 120   | Actor   | Cheap reads.                                                       |
| `order_create` | `POST /api/orders`                          | 30         | 100   | Actor   | 100 simultaneous retries of one checkout must all get an answer.   |
| `order_read`   | `GET /api/orders/:id`                       | 240        | 120   | Actor   | Polling several orders each second.                                |
| `order_status` | `POST /api/orders/:id/status`               | 600        | 600   | Actor   | One restaurant may receive all 300 orders and move each twice.     |
| `location`     | `POST /api/riders/:id/location`             | 60         | 60    | Actor   | Five times the assessed rate of one ping per 5 seconds.            |
| `offer_read`   | `GET /api/riders/:id/offers`                | 240        | 120   | Actor   | Polling up to four times each second.                              |
| `offer_accept` | `POST /api/riders/:id/offers/:id/accept`    | 60         | 100   | Actor   | 100 simultaneous retries of one acceptance must all get an answer. |
| `route_read`   | `GET /api/riders/:id/route`                 | 240        | 120   | Actor   | Same as offers.                                                    |
| `tracking`     | `GET /api/orders/:id/track`                 | 20         | 20    | Actor   | New streams only. Allows reconnecting after a restart.             |
| `support`      | `POST /api/support/ask`                     | 10         | 10    | Actor   | May lead to paid inference.                                        |
| `admin`        | `GET /api/admin/delays`, `/api/admin/surge` | 60         | 60    | Actor   | Heavier aggregate reads.                                           |

These are never limited: the signed payment webhook, `/health`, `/ready`, `/docs`, and the dispatch worker, which uses the database directly.

### Order of checks

```mermaid
flowchart LR
    R[Request] --> T{Valid active token?}
    T -->|No| U[401]
    T -->|Yes| L{Allowance left?}
    L -->|No| X[429, nothing else runs]
    L -->|Yes| O{Role, input and ownership}
    O --> H[Handler]
```

The allowance is charged before the role check and body parsing, so wrong-role, invalid and conflicting requests also count. A request with a bad token is answered 401 without touching the store.

**Idempotent retries consume allowance.** The check runs before the key is read. A rejected checkout stores no key and creates no order, so the client keeps the same key and retries after the stated wait. Replays keep their existing 200 response.

## Identity and proxies

Authenticated limits use the actor ID loaded by the authentication hook. Headers, path IDs and body fields cannot select another actor's allowance.

Address limits normalise IPv4-mapped IPv6 to IPv4 and group IPv6 by `/64`, since one customer usually controls that whole range. Addresses and actor IDs are stored only as HMAC-SHA256 digests under a key derived from `JWT_SECRET`. An unkeyed digest of an IPv4 address could be reversed by trying them all. Rotating `JWT_SECRET` resets every allowance.

`TRUSTED_PROXIES` lists proxy addresses or CIDR ranges. It is empty by default, and `X-Forwarded-For` is then ignored. When the connecting peer is listed, Fastify walks the header from the right and stops at the first untrusted address, so a value prepended by the client has no effect. Ranges covering every address are refused at startup.

> **Required before enabling behind Nginx.** The container sees every public client as the Docker gateway. With `TRUSTED_PROXIES` empty, all clients share one login and one provisioning allowance. One abuser could then block everyone's login. The existing process-local throttle has the same weakness in production today. Set `TRUSTED_PROXIES` to the gateway address that the API container actually sees. The checked-in Nginx configuration already overwrites `X-Forwarded-For` with the real peer.

## Login

With distributed limits on, the shared policy replaces the process-local throttle. With them off, the original throttle is unchanged. Every attempt counts, successful or not, and is charged before Argon2id runs. Known and unknown logins get identical responses.

There is no separate limit per account. Anyone who knows a login name could use one to keep its owner out. The trade-off is that guessing spread over many addresses is slowed only by the concurrent login cap and the cost of the hash. Allowance returns within 6 seconds, so there is no lasting lockout. People sharing one public address also share the login allowance.

## Payment webhook

The webhook is exempt. Payment providers send from few addresses, so an address limit could delay valid settlements. Limiting only invalid callbacks was considered and rejected: checking an HMAC over at most 8 KB costs less than the database write that would count it. Signature, timestamp, replay and uniqueness checks are unchanged.

## Tracking streams

Only opening a stream is charged. Frames, heartbeats and open streams cost nothing, and an exhausted allowance never closes a stream. Reconnecting with `Last-Event-ID` is an ordinary admission and replays as before. The [concurrent stream limits](TRACKING.md) still apply separately and return 429 with their own codes. A rate limit bounds how often streams open. A concurrency limit bounds how many are open.

## Support and inference

A rejected question reads no order evidence and makes no provider call. Four controls stay separate:

| Control                   | Scope       | Effect when reached         |
| ------------------------- | ----------- | --------------------------- |
| Request allowance         | All APIs    | 429                         |
| Inference concurrency     | One process | Local deterministic answer  |
| Provider failure cooldown | One process | Local deterministic answer  |
| Provider account quota    | Provider    | Cooldown, then local answer |

The allowance bounds each customer. It does not enforce a shared provider budget. Many customers together, or several API processes, can still exhaust the provider's quota.

## HTTP behaviour

Observed in the two-container smoke test:

```http
HTTP/1.1 429 Too Many Requests
Cache-Control: no-store
Retry-After: 6
RateLimit-Policy: "support";q=10;w=60
RateLimit: "support";r=0;t=60
X-Request-ID: 356f33e8-29bd-4d1b-ba42-26db1a0f8cc3

{"error":{"code":"RATE_LIMIT_EXCEEDED","message":"Too many requests. Try again later.","request_id":"356f33e8-29bd-4d1b-ba42-26db1a0f8cc3"}}
```

`Retry-After` is the wait for one more request. In `RateLimit`, `r` is the number of requests left and `t` is the seconds until the full burst returns. The names follow the [IETF draft](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/), which can still change. Admitted responses carry the two `RateLimit` headers. No subject, digest or address is exposed.

## Store failure

No decision is ever reported as an exhausted limit.

| Policy                          | When PostgreSQL cannot decide                                          |
| ------------------------------- | ---------------------------------------------------------------------- |
| `login`, `provision`, `support` | Refuse with 503 `RATE_LIMIT_UNAVAILABLE` and `Retry-After: 1`.         |
| All others                      | Admit. Authentication, ownership and business constraints still apply. |

The refused group protects password guessing, public provisioning and paid inference. The others need the same database to do any work, so refusing them would mostly hide the real error. A failed check makes one bounded attempt through the existing pool, with no retry. In a full outage, authenticated requests already fail while loading the actor and never reach the limiter. There is no circuit breaker, because an abuser able to cause errors could use one to turn limits off.

## Cleanup and logs

A subject whose arrival time has passed has a full burst, exactly like a missing row. Each API deletes rows whose hour has ended, `RATE_LIMIT_CLEANUP_SECONDS` apart (default 60, range 5–3600). A batch locks at most 1,000 rows with `SKIP LOCKED` and rechecks each row before deleting. A sweep runs at most 20 batches and continues one second later if more remain. Several APIs can sweep together.

A row is removed at most one hour and one sweep after its allowance has fully returned. The table therefore holds at most one row per policy for each subject seen in little more than the last hour, unless sweeps fall behind.

At the same interval each API logs one summary with allowed, rejected and undecided counts, the longest wait and store latency per policy. The first store failure per policy and interval is logged as a warning. Logs contain no subjects, addresses or tokens. There is no new admin endpoint.

## Enabling

| Variable                     | Default | Meaning                                                        |
| ---------------------------- | ------- | -------------------------------------------------------------- |
| `RATE_LIMIT_ENABLED`         | `false` | Exact `true` or `false`. Use the same value on every instance. |
| `RATE_LIMIT_CLEANUP_SECONDS` | `60`    | Sweep and summary interval.                                    |
| `TRUSTED_PROXIES`            | empty   | Proxy addresses or CIDR ranges, separated by commas.           |

1. Apply migration `0012_rate_limits` and grant the runtime role `SELECT`, `INSERT`, `UPDATE` and `DELETE` on `rate_limits`. `ops/release` includes the grant.
2. Set `TRUSTED_PROXIES`, then confirm that two clients at different public addresses have separate login allowances.
3. Enable the flag on every instance together. An instance with the flag off enforces only its local login throttle.
4. Watch rejected and undecided counts, store latency and pool use.

To roll back, set the flag to `false` and restart. The table can stay.

## Performance

Measured on 25 December 2026 at `fd9ec10` with one image, two API containers and one PostgreSQL container. Docker Desktop on a Windows laptop had 12 CPUs and 7.58 GiB, and also ran an unrelated idle development stack. Workloads ran one at a time. Latency is what the client saw, in milliseconds.

### Evaluator traffic

100 riders, 10 restaurants and 300 customers used one address. Riders sent GPS every 5 seconds, 300 paid orders arrived over 40 seconds, 100 customers tracked theirs, and every order was delivered. Cells show seed 17 / seed 23, one run each.

| Metric                                   | Limits off       | Limits on               |
| ---------------------------------------- | ---------------- | ----------------------- |
| Requests, unexpected errors              | 6,813 / 6,799, 0 | 6,810 / 6,686, 0        |
| Requests rejected by limits              | n/a              | 0 / 0                   |
| Requests per second                      | 127.8 / 127.3    | 127.5 / 128.0           |
| GPS ping p50                             | 12.6 / 12.1      | 13.9 / 13.5             |
| GPS ping p95                             | 132.9 / 194.8    | 156.1 / 102.5           |
| GPS ping p99                             | 249.4 / 328.0    | 286.5 / 240.5           |
| Offer read p50                           | 13.2 / 10.7      | 13.2 / 11.9             |
| Offer read p95                           | 66.3 / 57.6      | 73.1 / 72.8             |
| Offer read p99                           | 294.2 / 341.0    | 331.5 / 312.1           |
| Checkout and payment p95                 | 256.7 / 340.6    | 264.9 / 224.0           |
| Status change p95                        | 70.1 / 111.9     | 77.5 / 73.9             |
| GPS to SSE p50                           | 45.3 / 44.0      | 45.7 / 46.4             |
| GPS to SSE p95                           | 243.0 / 92.9     | 268.0 / 242.8           |
| READY to first offer p95                 | 326.1 / 313.4    | 244.6 / 245.3           |
| SQL statements                           | 33,160 / 33,156  | 39,654 / 39,273         |
| Total SQL execution time                 | 4,583 / 4,477    | 5,791 / 5,468           |
| Limiter SQL mean                         | n/a              | 0.16 / 0.15             |
| Limiter time seen by the API, mean / max | n/a              | 3.6 / 80.1, 3.4 / 100.7 |
| Peak database sessions                   | 23 / 23          | 23 / 23                 |
| Peak sessions waiting for a lock         | 1 / 2            | 2 / 1                   |
| Delivered, constraint violations         | 300, 0 / 300, 0  | 300, 0 / 300, 0         |

- Median latency rose by about 1–2 ms on most routes. Throughput is set by the schedule, so equal rates do not show equal capacity.
- Limits added about a fifth more SQL statements and 22–26% more SQL execution time. This is the main cost.
- Tail latency moved in both directions between seeds. Two runs per mode cannot separate that from noise, so it is not evidence of an improvement or a regression.
- API memory was 118–131 MiB per container in most samples, with no consistent difference. One sample read 60 MiB. PostgreSQL used 255–270 MiB.
- After each run the limiter table held about 1,025 rows in 0.4 MB. Over 99% of updates were HOT.

### One abusive customer

One customer sent requests over 20 connections for 20 seconds, a quarter of them support questions. Meanwhile 60 others polled their orders, 20 of them held tracking streams, and 100 riders sent GPS. One run per mode, seed 17.

| Metric                                | Limits off    | Limits on     |
| ------------------------------------- | ------------- | ------------- |
| Abuser's order reads admitted         | 11,612        | 199           |
| Abuser's support questions admitted   | 3,727         | 13            |
| Abuser's requests rejected            | 0             | 21,003        |
| Legitimate requests rejected          | 0             | 0             |
| Streams closed                        | 0             | 0             |
| Other customers' order read p50 / p95 | 27.0 / 76.8   | 28.9 / 88.2   |
| GPS ping p50 / p95                    | 104.4 / 248.4 | 121.3 / 258.8 |
| Total SQL execution time              | 5,633         | 4,110         |

Limits capped the abuser's admitted work at the documented allowance and cut SQL execution time by 27%. **They did not make other customers faster in this run.** The abuser sends its next request as soon as the last is answered, and quick rejections let it send 38% more requests. Each one still costs authentication, the limiter and Node.js time. A sustained flood needs a limit in front of the application too.

### Shared race

One customer sent 100 parallel questions across both APIs. Five customers did this in turn. Every round admitted exactly 10 and rejected 90. Rounds took 92–338 ms, and the row lock made the limiter's mean time 45 ms as seen by the API. That queue exists only for one actor racing itself.

### Storage and cleanup

The table was filled with 100,000 expired and 10,000 active rows, 19.8 MB in total, while 50 customers kept reading.

| Metric                         | Result                                      |
| ------------------------------ | ------------------------------------------- |
| All expired rows removed after | 4.5 seconds, in five sweeps of 20,000       |
| One sweep                      | 33–80 ms                                    |
| Active rows removed            | 0                                           |
| Concurrent reads p50 / p95     | 13.0 / 132.5 ms, no errors                  |
| Admission plan                 | Primary key conflict update, 0.20 ms        |
| Cleanup plan, 1,000 rows       | Expiry index and direct row access, 1.99 ms |

Deleting does not shrink the file. After a vacuum PostgreSQL reuses the space.

The first cleanup query joined the batch back to the table and read all 110,000 rows for every 1,000 deleted, taking 44.7 ms. The current query addresses the locked rows directly. The benchmark now fails if that plan contains a sequential scan. An earlier evaluator trial sent all 100 GPS pings at the same instant, and its GPS-to-SSE metric counted old positions replayed at assignment, which gave a false median of 1.7 seconds. The workload now spreads pings and counts only positions sent after assignment. That trial is excluded above.

## Limitations

- Limits are estimates from the assessed workload. The evaluator's real request pattern is unknown.
- Every limited request adds one database round trip, or two when rejected. A sustained flood still uses the shared pool.
- A crash of PostgreSQL, or a failover to a physical replica, resets allowances.
- If the database clock steps backwards, waits grow by the size of the step.
- Clients behind one address share login and provisioning allowances.
- Provider quota is not coordinated between processes.
- Measurements used one Windows laptop with local containers, not the production host.

## Reproduce

Build the image, then run each workload on its own.

```sh
docker build -t tomato-live-api:phase10 .
corepack pnpm test
corepack pnpm test:integration
corepack pnpm limits:smoke
corepack pnpm limits:bench evaluator off 17
corepack pnpm limits:bench evaluator on 17
corepack pnpm limits:bench mixed off 17
corepack pnpm limits:bench mixed on 17
corepack pnpm limits:bench race on
corepack pnpm limits:bench storage on
```

Each command creates its own PostgreSQL and two API containers, removes them afterwards and writes a summary under the ignored `.tools/` directory. No workload calls an AI provider.
