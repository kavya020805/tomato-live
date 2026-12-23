# Deployment

Run one always-on Linux amd64 API container behind a public HTTPS endpoint, with a direct connection to persistent PostgreSQL 17 with PostGIS. The production Compose file supports a single VPS with a host-side reverse proxy. A managed container and database can use the same API image. Confirm auto-sleep is disabled and plan monitoring, backups and renewals through at least **31 January 2027**.

## Configuration and secrets

| Variable                                               | Deployment value                                                                                                                                                                                            |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                         | Required by API and migration runner. Use a `postgresql://` URL with hostname and database. Percent-encode special characters in user and password.                                                         |
| `JWT_SECRET`                                           | Required by API. Generate 32 random bytes encoded as unpadded base64url. Keep the same key across replicas and restarts. Rotation invalidates existing tokens.                                              |
| `PAYMENT_WEBHOOK_SECRET`                               | Required by API. Set the exact evaluator or payment sender value in protected runtime settings. Use an independent generated value for isolated testing.                                                    |
| `HOST`, `PORT`                                         | Bind `HOST=0.0.0.0` in a container. The image defaults to port `3000` and accepts the platform's `PORT`.                                                                                                    |
| `LOG_LEVEL`                                            | Defaults to `info`. Logs are structured JSON on standard output.                                                                                                                                            |
| `JWT_TTL_SECONDS`, `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` | Default to `3600` and `300`. Match confirmed evaluator requirements and keep the host clock synchronized.                                                                                                   |
| `ENABLE_EVAL_ENDPOINTS`                                | Defaults to `false`. Set `true` only in the evaluation environment when requested. `/api/eval/actors` is unauthenticated when enabled. Use an isolated database and agree on fixture retention and cleanup. |

Use a password manager or `openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'` in a private shell to generate signing material, capturing the result directly into protected settings. Generate separate keys and a database password. Keep secrets out of build args, VCS, shell history, shared logs and chat. On a VPS, use an owner-readable environment file outside the checkout (`chmod 600`), or a secret manager. Restrict Docker access and use `docker compose config --quiet` for validation because full config output contains credentials.

## Optional hosted support

Keep `SUPPORT_AI_ENABLED=false` until the [data boundary and verification](SUPPORT.md#hosted-inference) are acceptable. Enable with the exact string `true` and inject `GROQ_API_KEY` at API runtime only. The production Compose service forwards these settings. The Docker context excludes environment files. Never provide the key to the image build, CI or a standalone worker. Permit outbound HTTPS to `api.groq.com`. Rotate the key by replacing protected runtime settings and recreating the API.

| Setting                  | Default               | Allowed                                               |
| ------------------------ | --------------------- | ----------------------------------------------------- |
| `GROQ_MODEL`             | `openai/gpt-oss-120b` | Default or `openai/gpt-oss-20b`                       |
| `SUPPORT_AI_DEADLINE_MS` | 7000                  | 500–15000 for both rounds combined                    |
| `SUPPORT_AI_CONCURRENCY` | 4                     | 1–32 workflows per API process                        |
| `SUPPORT_AI_MAX_TOKENS`  | 512                   | 128–1024 completion tokens per round                  |
| `SUPPORT_AI_COOLDOWN_MS` | 15000                 | 1000–120000, extended for retry guidance up to 120000 |

Invalid enabled settings cause a sanitized startup warning and local answers. Readiness depends on PostgreSQL. No startup provider probe runs. Watch the structured `support.outcome`, request counts, elapsed time and reported token totals. A sustained authentication failure calls for verification of protected settings. Disable hosted use and recreate the API to roll back without a migration. Allow time for the inference deadline and final SQL read in the reverse proxy. Multiple API processes multiply the concurrency allowance.

## PostgreSQL and rollout order

1. Provision PostgreSQL 17 with persistent storage. Verify `SHOW server_version;` and `SELECT postgis_lib_version();` against the target database. The server must have PostGIS packages available. Have the database administrator install `CREATE EXTENSION IF NOT EXISTS postgis;` if the migration role lacks extension privileges. The migration role needs schema/table DDL, and the runtime role needs application DML and access to required sequences and PostGIS functions. Use separate roles where supported, including privileges for newly migrated objects.
2. Use `?sslmode=verify-full` on the direct managed endpoint, with the certificate DNS name in the URL. For a private CA, mount its PEM read-only and append `&sslrootcert=/run/certs/db-ca.pem` in both API and migration environments. Leave verification enabled. Discard provider URL options that weaken verification, such as `sslmode=no-verify` or `uselibpqcompat=true` with `sslmode=require`. Use `sslmode=disable` only for the local private bridge configuration shown below. The installed driver reads TLS parameters from the URL. [node-postgres TLS options](https://node-postgres.com/features/ssl) · [Driver URL semantics](https://github.com/brianc/node-postgres/tree/master/packages/pg-connection-string#tcp-connections)
3. Back up the database before a schema rollout. Build and retain an immutable image tag per revision on a Linux amd64 host or builder with registry access. The image uses a digest-pinned Node base and pnpm frozen installs, compiles TypeScript in a build stage and installs production dependencies separately. The final stage uses UID 1000 and needs only its compiled files and runtime dependencies. This is pinned dependency resolution with versioned inputs. The audit did not compare build digests for byte-for-byte reproducibility.
4. Run the compiled migration command once per rollout against the direct endpoint. Kysely holds a PostgreSQL migration lock and records applied migrations. Wait for exit status 0 before starting or replacing the API. Reruns are safe. Recover or retry a failed release task before rolling out. Automatic migration from API startup is disabled.
5. Start the API and require both probes to return 200 before routing traffic. `/health` checks the process. `/ready` executes a PostgreSQL/PostGIS query and returns 503 during an outage or when PostGIS is missing. Startup is independent of database availability and recovers on subsequent requests. Readiness does not verify the application schema revision, so the migration gate is required. Send SIGTERM with at least 30 seconds for Fastify and the database pool to close.

The pool allows 10 connections per process with a 2-second connection or checkout timeout, 10-second idle eviction, a 2-second server statement timeout and a 3-second client query timeout. Migrations use 60- and 61-second statement and query limits. Budget for old and new API replicas during rollout plus migrations, workers and administration. Use a direct endpoint initially. A pooler must be tested with the driver's startup parameters (`options` for UTC and `statement_timeout`), transactions and migration locking before adoption. Validate the two-second connection budget from the chosen hosting region. [Pool settings](https://node-postgres.com/apis/pool)

## Docker

For a managed container platform, build `docker build --platform linux/amd64 -t tomato-live-api:<revision> .` using the actual revision in the tag. Set the runtime variables above. Use the same image in a release job with command `node apps/api/dist/db/migrate.js`, then start the API with the image default command. With Docker directly, pass environment values by name (`--env DATABASE_URL`, and `--env JWT_SECRET` and `--env PAYMENT_WEBHOOK_SECRET` for the API). Mount the database CA if required in both containers.

For a VPS, use `compose.production.yaml` on its own. It has a separate project and named volume, no host database port, a loopback-only API port, container health checks, rotated logs and `unless-stopped` restart policies. The DB and API share a Compose network. Set `POSTGRES_PASSWORD`, select `POSTGRES_USER` and `POSTGRES_DB` (both default to `tomato_live`), and set `DATABASE_URL` to the matching user and database at `db:5432` with `?sslmode=disable`. The stock PostGIS container uses this bootstrap user as its administrator. Add a lower-privilege runtime role before serving public traffic, and pass a separate migration URL from a protected environment when running the one-off command (add `-e DATABASE_URL` to `compose run` with the migration URL exported for that command only). `POSTGRES_*` initializes a new volume. Rotate passwords in the database and deployment settings together on an existing volume. Set `TOMATO_API_IMAGE` to a revision tag and `TOMATO_API_PORT` to the host proxy upstream port if other than `3000`.

```sh
# Run from the checkout on the VPS with the protected file already provisioned.
dc() { docker compose --env-file /etc/tomato-live/deploy.env -f compose.production.yaml "$@"; }
dc config --quiet &&
  dc build api &&
  dc up -d --wait db &&
  dc run --rm --no-deps api node apps/api/dist/db/migrate.js &&
  dc up -d --no-build --wait api
curl -fsS http://127.0.0.1:3000/health
curl -fsS http://127.0.0.1:3000/ready
```

Keep the proxy on the host for this loopback binding. Terminate TLS with a trusted certificate, redirect HTTP, and preserve the request path, methods, authorization header, webhook signature header and exact webhook body. Align proxy timeouts and body limits with application routes. Fastify currently leaves proxy trust off. The process-local login limiter may see all proxied requests under one IP. Verify with the chosen proxy. If forwarded client IPs are needed, trust only the known proxy and let it replace forwarded headers. Account for per-process rate limits and every replica's pool before scaling. [Compose service reference](https://docs.docker.com/reference/compose-file/services/)

## Backups, rollback and smoke checks

- Schedule encrypted off-host backups. For a logical backup, run `pg_dump -Fc` as an authorized user and protect its output. For a managed database, confirm backup retention and point-in-time recovery. Preserve role and grant definitions separately. Test `pg_restore` into a separate PostgreSQL 17/PostGIS database and verify migrations, row counts and API reads. Keep the Compose data volume when replacing containers. [PostgreSQL backup and restore](https://www.postgresql.org/docs/17/backup-dump.html)
- Roll back by starting the retained prior image with `--no-build` if it is compatible with the migrated schema. For an incompatible change, use a tested forward fix or restore into a separate database and coordinate cutover. Agree how to reconcile transactions after the backup before restoring over live state.
- From outside the host, check the public HTTPS certificate, `/health`, `/ready` and `/docs/json`. Verify an authenticated order flow, a signed webhook and an expected rejection/replay with disposable evaluator fixtures. Confirm the evaluator route visibility, low log sensitivity and a clean restart with a persisted order. Confirm backup restore and external uptime alerts before evaluation.
- Use `/health` for liveness and `/ready` for traffic eligibility. VPS Compose marks the container unhealthy during a database outage. Its restart policy responds to process exits. Alert on an unhealthy service and diagnose the database separately.

## Measured resources

One local run on Windows 11, Intel Core i5-11400H, Docker Desktop Engine 29.6.2 with Linux amd64 containers, 12 logical CPUs and 7.58 GiB available to Docker. PostgreSQL 17.12, PostGIS 3.7.0 and Node 24.24.0. Images were already local for startup timing, and neither container had a custom memory cap. Times include Compose container creation and probe polling.

| Measurement                                         |                               API |                    PostgreSQL with PostGIS |
| --------------------------------------------------- | --------------------------------: | -----------------------------------------: |
| Image content size (`docker image inspect`)         |                  86,954,924 bytes |                          250,083,699 bytes |
| Local image disk usage (`docker image ls`, rounded) |                            380 MB |                                       1 GB |
| Idle memory, three `docker stats` samples           |                   44.14–44.64 MiB |                            47.84–48.61 MiB |
| Active memory, three `docker stats` samples         |                   63.37–98.61 MiB |                            65.53–70.05 MiB |
| Idle CPU, including health checks                   |                          0–13.50% |                                0.07–16.62% |
| Active CPU (100% is one logical CPU)                |                    122.30–134.27% |                               70.16–74.64% |
| Startup to first successful probe                   | `/health` 2.73 s, `/ready` 2.86 s | TCP PostGIS query 6.56 s on a fresh volume |

Active samples cover 1,279 successful order creations in 5.66 seconds from four concurrent local request loops. The probes account for periodic idle activity. Samples do not capture transient peaks, sustained load, backups, native login traffic or future features. `du -sk` on PGDATA (including WAL) reported 104,392 KiB just after migrations, 105,536 KiB after the workload, and 104,608 KiB on the existing development volume. Live database files are separate from image disk usage.

| Starting configuration             | Assessment                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 512 MiB API with separate database | Reasonable initial app allocation for this release. The highest sampled API memory was about 99 MiB, leaving room for bursts, GC and native allocations. Test on the actual plan and choose an always-on tier.                                                                                                             |
| 1 GiB combined                     | Candidate minimum for a lean, low-traffic host. About 169 MiB combined at the highest sampled workload point leaves roughly 855 MiB for cache, OS, Docker, proxy and peaks. Verify under the host's actual limits before relying on it.                                                                                    |
| 2 GiB combined                     | Recommended starting point for a small colocated VPS with 2 vCPUs and roughly 20 GiB SSD. The additional memory covers shared cache, traffic bursts, future worker and SSE overhead, and backup/maintenance activity. Size storage for image rollbacks, WAL growth, logs and fixture retention, and keep backups off-host. |

Treat these as sizing estimates. Watch memory, CPU throttling, disk growth, pool timeouts and readiness on the selected host before evaluation. Availability still depends on selecting a host and database, verifying HTTPS and backups, setting evaluator credentials and limits, and providing uptime coverage through the deadline.

## Phase 4 location operations

Run the standard migration command before routing pings to the new image. Migration `0005_rider_locations` starts empty. Rolling back the API can leave the additive table intact. Keep database clocks synchronized. Limit access to the current coordinates, including backups. An offline point remains stored until replaced or the profile is deleted. Avoid request-body logging in proxies.

The [local HTTP and PostGIS measurements](GEOSPATIAL.md) retain the existing pool of ten per process and timeout budget. Include each API replica and standalone worker in connection budgeting. Track statement timeouts, WAL rate and vacuum progress under sustained movement.

## Phase 5B dispatch operations

Drain older APIs and workers before applying migrations through `0007_assignments`. The migration validates existing rows and rebuilds the due index under database locks. Allow a maintenance window. Restart only assignment-aware binaries. Old workers can mistake accepted slots for expired reservations. Prefer a forward fix once assignments exist. Production Compose defaults `DISPATCH_WORKER_ENABLED` to true. Local API startup defaults to false. Verify the start log, due queue age and pending offers separately from API probes. Monitor transaction failures, lock waits and overdue reservations.

- `DISPATCH_WORKER_CONCURRENCY` is 1–4 per process, default 2. In combined mode at least six of ten pool connections remain available to the API when workers are busy.
- `DISPATCH_POLL_INTERVAL_MS` is 50–5000, default 250. `DISPATCH_RADIUS_METERS` is 1–50000, default 3000. Freshness and lifetime stay at 60 and 30 seconds.
- For independent operation disable embedded polling and run `node apps/api/dist/worker.js` from the same image with `DATABASE_URL` and the tuning values. This entry point always runs dispatch and needs no signing secrets. Allow for its own ten-connection pool.
- SIGTERM interrupts idle waits, drains active transactions and closes the pool. Abrupt exit leaves committed requests recoverable. Monitor open requests with `assigned_at IS NULL AND invalidated_at IS NULL`. Count occupied slots with `slot_limit IS NOT NULL`. Investigate prolonged offline assignments manually before any intervention. Never clear an assigned slot just because its original deadline passed.

## SSE and frontend

- Budget one additional session for each API process that serves tracking. Use a direct connection or a verified session-preserving proxy for `LISTEN`. Transaction and statement poolers cannot provide persistent channel subscriptions. If the ordinary `DATABASE_URL` uses a transaction pooler, set `TRACKING_DATABASE_URL` to a verified direct URL for the same database, preserving the TLS configuration above. Standalone workers open no tracking listener.
- Route `/api/orders/:id/track` to the API. Disable response buffering and compression for it. For Nginx use `proxy_buffering off` and `gzip off` in the route's location. Forward `Authorization` and `Last-Event-ID`. Set proxy read and gateway idle timeouts comfortably above the configured heartbeat, for example 60 seconds for the default 15-second heartbeat. Preserve `Cache-Control` and verify real incremental delivery from outside the proxy. Clients reconnect across replicas using the [tracking contract](TRACKING.md). Keep the 30-second container stop grace period for stream closure and ordinary in-flight responses.
- Serve the compiled React assets on the same origin where practical. Reserve API, probe, docs and SSE paths ahead of SPA fallback. Cache fingerprinted assets and revalidate the HTML entry point.
