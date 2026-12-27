# Deployment

## Lightsail operations

First deployed 23 December 2026. The [release record](../PROGRESS.md#phase-7c-deployed--23-december-2026-ist) covers the successful external order workflow, AI trace, SSE replay after restart, verified backup restore, resource sample and operational limits. The current release is [`a469a4f`](https://github.com/kavya020805/tomato-live/commit/a469a4fdbd08368223593a7336a1067c370f4ed5), deployed on 27 December 2026. See the [Phase 13A release](#phase-13a-release).

The competition host runs Ubuntu 24.04 amd64 in Mumbai. The [web client](https://13.200.89.70) is at the root, with the [live demo](https://13.200.89.70/demo) and [operations](https://13.200.89.70/operations). Use [Swagger](https://13.200.89.70/docs), [OpenAPI](https://13.200.89.70/docs/json), [health](https://13.200.89.70/health) and [readiness](https://13.200.89.70/ready). Use synthetic data only. Anyone can provision evaluation actors. Do not seed real accounts or send funds. Confirm fixture retention with the organizer.

### Release from Windows

Use PowerShell 7.4+ for binary pipelines, Docker Desktop with Linux containers, Git and OpenSSH. Set `TOMATO_SSH_KEY` privately to the identity path or supply `-IdentityFile`. Verify the host fingerprint independently in the provider console with `sudo ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` before enrolling it. Stop on a mismatch. Choose an exact reviewed commit on GitHub main with passing checks.

```powershell
$revision = git rev-parse HEAD
./ops/deploy.ps1 -Revision $revision -VerifyOnly
./ops/deploy.ps1 -Revision $revision
./ops/deploy.ps1 -Revision $revision -Web
```

The [release client](../ops/deploy.ps1) checks ancestry against fetched main, builds only committed inputs and streams the tagged linux/amd64 image over SSH when missing. It installs that revision's Compose file under `/opt/tomato-live/releases/<sha>`. The root-owned [release helper](../ops/release) checks the revision label and database health, takes a backup and invokes `node apps/api/dist/db/migrate.js` once with owner credentials. It grants application privileges, replaces only the API with the locally loaded image and checks loopback routes. Windows verifies public probes. Keep previous images, Compose files, the same project name, secrets, TLS configuration and database volume. The active release is linked at `/opt/tomato-live/current`.

Use only backward-compatible additive migrations with this procedure. Review grants for new tables, Docker inputs, service names and pinned database versions before each release. Host helpers are installed separately after review. No automatic deployment runs on push. A single API replacement briefly interrupts service. For failure after migration, verify schema compatibility and run `./ops/deploy.ps1 -Revision $previousFullSha -Rollback` with a previously healthy release. This skips migration and switches the API only. Never remove volumes or downgrade a live schema. Use a forward fix for incompatible changes.

### Provisioning notes

These are first-install steps. Keep the Lightsail firewall restricted to web traffic and authorized SSH sources. Install from [Docker's Ubuntu repository](https://docs.docker.com/engine/install/ubuntu/), Ubuntu packages for Nginx, Git, curl and CA certificates, and the official Certbot classic snap. Enable Docker, containerd and Nginx at boot. Keep Docker access privileged. Create root-only directories `/opt/tomato-live`, `/etc/tomato-live` and `/var/backups/tomato-live`. Install the reviewed files from [ops](../ops) as root, with mode 750 for executable helpers and 644 for systemd units.

Create `/etc/tomato-live/deploy.env` with mode 600 and single-quoted values. Use database `tomato_live`, owner `tomato_owner` with a new 32-byte lowercase hex password and a separate random password for the non-superuser login `tomato_api`. Point the runtime URL at `db:5432` with that login on the private bridge. Keep the owner password format for the release helper. Supply a new base64url JWT key, organizer webhook key and Groq key through protected input. Set `ENABLE_EVAL_ENDPOINTS=true`, `SUPPORT_AI_ENABLED=true` and the combined worker defaults below. Leave host port 3000 bound to loopback.

From a release directory containing the verified Compose file, as root, initialize the named volume once and create the restricted login using the interactive password prompt.

```sh
dc() { docker compose --env-file /etc/tomato-live/deploy.env -f compose.production.yaml "$@"; }
dc config --quiet
dc up -d --wait db
dc exec db createuser -U tomato_owner --pwprompt --no-superuser --no-createdb --no-createrole tomato_api
```

Install `backup`, `restore-check`, `release`, `release-web`, `configure` and `check-tls` in `/opt/tomato-live`. Install both service/timer pairs under `/etc/systemd/system`. Run `systemctl daemon-reload` and `systemctl enable --now tomato-backup.timer tomato-tls.timer`. Run the release command after configuring HTTPS.

### IP certificate and proxy

Serve only the port 80 block of [nginx.conf](../ops/nginx.conf) initially, with the stock default site disabled. Create `/var/www/acme/.well-known/acme-challenge` and check a disposable file from outside. Use the [Let's Encrypt IP webroot procedure](https://letsencrypt.org/2026/03/11/shorter-certs-certbot) with Certbot 5.4 or newer. Issue once. Then install the full site and the executable renewal hook.

```sh
cd /opt/tomato-live
/snap/bin/certbot certonly --non-interactive --agree-tos --preferred-profile shortlived \
  --webroot -w /var/www/acme --ip-address 13.200.89.70
install -m 644 nginx.conf /etc/nginx/sites-available/tomato-live
install -m 755 reload-nginx /etc/letsencrypt/renewal-hooks/deploy/tomato-live
nginx -t && systemctl reload nginx
```

Keep the enabled site symlink in place. The [Nginx proxy](https://nginx.org/en/docs/http/ngx_http_proxy_module.html) uses HTTP/1.1 without buffering or compression and a 120-second read timeout for the 15-second heartbeats. Headers including authorization, cursor, signature and idempotency key pass through with the original entity bytes. Nginx overwrites forwarded addresses and fixes the public host. Fastify trusts only the Docker gateway, `172.18.0.1`, so limits count each visitor's own address. See [rate limit configuration](#phase-10-rate-limit-configuration). The access log omits paths, queries, bodies and headers. Per-site request error logging is disabled to avoid retaining raw URLs. Check status counts, service journals and sanitized API logs instead.

Use these root checks for [renewal troubleshooting](https://eff-certbot.readthedocs.io/en/stable/using.html#renewing-certificates). Check port 80 and the webroot before retrying. Avoid forced live issuance for diagnostics.

```sh
systemctl list-timers 'snap.certbot*' 'tomato-*'
/snap/bin/certbot certificates
/snap/bin/certbot renew --dry-run --run-deploy-hooks --no-random-sleep-on-renew
journalctl -t tomato-cert -n 5
systemctl start tomato-tls.service
journalctl -u snap.certbot.renew.service -u tomato-tls.service -n 30
openssl x509 -in /etc/letsencrypt/live/13.200.89.70/cert.pem -noout -dates -issuer -ext subjectAltName
```

The snap timer checks twice daily. The hook validates configuration before reloading. The hourly TLS unit verifies the served chain and IP and fails if less than a day remains. Inspect `systemctl --failed` and the journal for renewal, reload and served-certificate failures. These host checks are journal-only. The external workflow also checks the served certificate and reports public reachability failures. Automatic failover is unavailable.

### External availability monitoring

[Production availability](https://github.com/kavya020805/tomato-live/actions/workflows/production-monitor.yml) probes the public IP from a standard GitHub-hosted Ubuntu runner at minutes 07, 22, 37 and 52 UTC. The job has a three-minute limit and one active run at a time. The read-only GET checks use curl's normal trust store, a four-second connection limit and an eight-second transfer limit. Selected transient transport errors get one retry after one second. HTTP status and content failures are reported on the first attempt. There are no production credentials, application writes or hosted AI calls.

The job summary reports status, end-to-end latency for the final attempt, attempts, the trusted certificate's issuer and validity interval, remaining lifetime and overall result. The HTTP request to `/ready` must redirect with 308 to the same path over HTTPS. The HTTPS root, `/demo` and `/operations` must serve the web client with its script and stylesheet, and an unknown path must return the JSON 404 of the API. The workflow checks successful health, readiness, Swagger HTML and OpenAPI operations against the [API contract](API_CONTRACT.md). It requires a matching IP SAN and at least 24 hours of certificate life. Logs include only sanitized results.

Run the same checks from the repository on Windows with the pinned Node version and a curl build that supports certificate details, such as Windows Schannel curl 8.23. Use GitHub CLI to dispatch the hosted check.

```powershell
node ops/monitor-production.ts
gh workflow run production-monitor.yml --ref main
```

In the workflow's run list, open the new run and inspect its summary. If an independent browser reports a privacy warning, record the error code, time and client environment, then compare the Windows and hosted results. Leave certificate verification enabled. For a trust or expiry failure, inspect the host TLS unit, Certbot timer and renewal hook and compare the issued and publicly served certificate. If HTTP fails from both clients, check Nginx and host reachability. If only readiness fails, check PostgreSQL and the API's sanitized service logs. For a content or redirect failure, compare the failing check to the current production route and proxy configuration.

#### Notifications and retirement

1. Watch the repository and open [GitHub notification settings](https://github.com/settings/notifications). Under **System → Actions**, enable **Email** and confirm the destination under your notification routing settings. [Manage Actions notifications](https://docs.github.com/en/subscriptions-and-notifications/how-tos/managing-github-actions-notifications)
2. With failures-only filtering temporarily off, dispatch a run from the account that should receive alerts. Check the inbox and spam folder for the matching run, then enable **Only notify for failed workflows** and save. Scheduled-run notifications go to the account associated with the schedule. Re-enabling a disabled workflow changes that account to the person who re-enabled it. [Scheduled-run notification routing](https://docs.github.com/en/actions/concepts/workflows-and-actions/notifications-for-workflow-runs)
3. After 31 January 2027, if monitoring is no longer required, run `gh workflow disable production-monitor.yml` or select **Disable workflow** in the workflow's Actions menu. Confirm it shows as disabled and produces no new scheduled runs. Existing runs can finish. [Disable a workflow](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows)

In practice GitHub has started this schedule only every three to seven hours. Do not rely on it for quick detection. A free external uptime service that requests `/ready` every five minutes would close that gap without any change to the server.

Scheduled workflows are best effort and can be delayed, dropped or disabled after 60 days of inactivity on a public repository. Check run history for gaps, particularly if no run has appeared for two expected intervals. A passing sample does not guarantee continuous availability. These checks cover one hosted vantage point, public routes and readiness, with no end-to-end coverage of authenticated flows, dispatch, SSE, the AI provider or backups. [GitHub scheduling limits](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)

### Scheduled backups and verification

The root-only [backup job](../ops/backup) runs daily at 01:15 UTC, retries failures after 15 minutes, checks the custom archive directory before publication and keeps the latest seven matching dumps including pre-release copies. Use the following as root.

```sh
systemctl start tomato-backup.service
systemctl list-timers tomato-backup.timer
systemctl --failed
journalctl -u tomato-backup.service -n 5
ls -lt /var/backups/tomato-live
/opt/tomato-live/restore-check "$archiveFilename"
```

Choose a filename from the listing. The [restore test](../ops/restore-check) creates a unique disposable database, restores with an error stop and five-minute limit, reports row counts and drops only the database it created. Preserve role definitions separately. Local dumps do not survive loss of the VPS.

A nonzero backup exit appears in the service journal and triggers a retry. An absent or stale archive also needs investigation, even if the timer is enabled. Check for a successful archive and journal entry after the 01:15 UTC run and investigate if the newest verified archive is more than 26 hours old. Check free disk space, database health and the journal before retriggering the service. Confirm a new archive is published and periodically exercise a disposable restore. The automatic archive-directory check is shallower than a restore. There is no off-host copy, scheduled restore, backup-age alert or remote backup failure notification in the current setup.

For an optional encrypted laptop copy, use a private directory outside the repository and a local GnuPG installation. From PowerShell 7.4+, choose a verified archive filename and the previously enrolled SSH identity. Enter the encryption passphrase only in GnuPG's secure prompt. Keep it separately. Verify the encrypted file before relying on it.

```powershell
if ($archiveFilename -cnotmatch '^tomato-[0-9]{8}T[0-9]{15}Z\.dump$') { throw 'Invalid archive name' }
ssh -T -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes -i $env:TOMATO_SSH_KEY ubuntu@13.200.89.70 "sudo -n cat /var/backups/tomato-live/$archiveFilename" |
  gpg --symmetric --cipher-algo AES256 --output "$archiveFilename.gpg"
gpg --output NUL --decrypt "$archiveFilename.gpg"
```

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

### Runtime grants for future migrations

On Lightsail, `ops/release` applies migrations as `tomato_owner`, then grants `tomato_api` `SELECT`, `INSERT` and `UPDATE` on an explicit table list before replacing the API. New tables do not enter that list automatically. The helper currently grants `USAGE` and `SELECT` on all sequences in `public`. When a migration needs a new sequence, review and narrow that grant to named sequences and the privileges actually used.

Migration `0010_batching` requires SELECT, INSERT and UPDATE on `rider_routes` even with formation disabled. The release helper grants these after migration. Use the same [batching settings](BATCHING.md#provisional-policy) for the API and standalone worker. Disable formation before rolling back to a version without route reconciliation and let active routes finish first.

Migration `0012_rate_limits` requires SELECT, INSERT, UPDATE and DELETE on `rate_limits`. DELETE serves only expired-row cleanup. The helper includes this grant. A Phase 10 review also found the `rider_routes` grant placed after the SQL block, where the shell would have run it as a command. It now runs with the other grants. Neither change has been used in a release.

For future migrations, inventory the tables, sequences and functions the API and worker will touch, including trigger side effects. Apply precise grants on the named objects in the reviewed host helper or a production grant step immediately after migration and before starting the new runtime. Grant `DELETE` only where an actual runtime cleanup operation needs it. Keep ownership and DDL with the migration role. Avoid blanket table grants, broad default privileges and elevated role membership. [PostgreSQL privilege reference](https://www.postgresql.org/docs/17/ddl-priv.html)

Rehearse the rollout and rollback against a disposable database with production-equivalent roles and grants. Connect as the restricted runtime login and exercise each new read, write, sequence, trigger and worker path, including existing API behavior. Confirm unused privileges remain unavailable and the previous image can use the additive schema. A readiness pass alone does not verify new application privileges.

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

Keep the proxy on the host for this loopback binding. Terminate TLS with a trusted certificate, redirect HTTP, and preserve the request path, methods, authorization header, webhook signature header and exact webhook body. Align proxy timeouts and body limits with application routes. Proxy trust is off unless `TRUSTED_PROXIES` is set, and all proxied logins then share one address limit. List only the known proxy, let it replace forwarded headers and verify with two client addresses. Account for the per-process login throttle when [shared limits](RATE_LIMITING.md) are off and every replica's pool before scaling. [Compose service reference](https://docs.docker.com/reference/compose-file/services/)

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

Treat these as sizing estimates. Watch memory, CPU throttling, disk growth, pool timeouts and readiness on the deployed host. Continued availability depends on the instance, database, certificate renewals and monitoring through the deadline.

## Phase 4 location operations

Run the standard migration command before routing pings to the new image. Migration `0005_rider_locations` starts empty. Rolling back the API can leave the additive table intact. Keep database clocks synchronized. Limit access to the current coordinates, including backups. An offline point remains stored until replaced or the profile is deleted. Avoid request-body logging in proxies.

The [local HTTP and PostGIS measurements](GEOSPATIAL.md) retain the existing pool of ten per process and timeout budget. Include each API replica and standalone worker in connection budgeting. Track statement timeouts, WAL rate and vacuum progress under sustained movement.

## Phase 5B dispatch operations

Drain older APIs and workers before applying migrations through `0007_assignments`. The migration validates existing rows and rebuilds the due index under database locks. Allow a maintenance window. Restart only assignment-aware binaries. Old workers can mistake accepted slots for expired reservations. Prefer a forward fix once assignments exist. Production Compose defaults `DISPATCH_WORKER_ENABLED` to true. Local API startup defaults to false. Verify the start log, due queue age and pending offers separately from API probes. Monitor transaction failures, lock waits and overdue reservations.

- `DISPATCH_WORKER_CONCURRENCY` is 1–4 per process, default 2. In combined mode at least six of ten pool connections remain available to the API when workers are busy.
- `DISPATCH_POLL_INTERVAL_MS` is 50–5000, default 250. `DISPATCH_RADIUS_METERS` is 1–50000, default 3000. Freshness and lifetime stay at 60 and 30 seconds.
- For independent operation disable embedded polling and run `node apps/api/dist/worker.js` from the same image with `DATABASE_URL` and the tuning values. This entry point always runs dispatch and needs no signing secrets. Allow for its own ten-connection pool.
- SIGTERM interrupts idle waits, drains active transactions and closes the pool. Abrupt exit leaves committed requests recoverable. Monitor open requests with `assigned_at IS NULL AND invalidated_at IS NULL`. Count occupied slots with `slot_limit IS NOT NULL`. Investigate prolonged offline assignments manually before any intervention. Never clear an assigned slot just because its original deadline passed.

## Phase 9 dispatch configuration

The production Compose file passes `SURGE_ENABLED` (default false) and `SURGE_REFRESH_MS` (default 3000, range 2000–5000 milliseconds). Keep flags consistent across APIs and standalone workers. The [pressure read](SURGE.md) uses existing grants and the existing pool. In combined mode allow one additional transient connection for the refresh, leaving five of ten with four busy lanes. Monitor refresh failures, age, expiry delay and waiting by cohort before enabling. Disable the flag to restore baseline priority. This phase stays local.

## Phase 10 rate limit configuration

The production Compose file passes `RATE_LIMIT_ENABLED` (default false), `RATE_LIMIT_CLEANUP_SECONDS` (default 60) and `TRUSTED_PROXIES` (default empty). Behind host Nginx the container sees every client as the Docker gateway. Inspect the API's Docker network for its gateway and set `TRUSTED_PROXIES` to that address before enabling limits. Otherwise all public clients share one login and one provisioning allowance. Never list a range that contains clients. Follow the [enabling and rollback steps](RATE_LIMITING.md#enabling). Rotating `JWT_SECRET` also resets allowances. This phase stays local.

## Phase 12B web client and demonstrations

`pnpm local:up` runs the same Nginx locations, image, restricted role and separate worker on one computer. On the server, change one thing at a time and check it before the next. Each step can stay in place if a later one is postponed.

1. Release the API with every new switch off. The release helper backs up, migrates and grants.
2. Set `BATCHING_ENABLED=true`, then `SURGE_ENABLED=true`. Production runs the worker inside the API process, so one setting covers both.
3. Set `TRUSTED_PROXIES` to the gateway of the API's Docker network and nothing wider. Then set `RATE_LIMIT_ENABLED=true`. Demonstrations are public writes, so do not offer them without working limits per client.
4. Publish the page with `deploy.ps1 -Web`, install `ops/nginx-web.conf` as `/etc/nginx/tomato-live-web.conf` and `ops/nginx.conf` as the site, run `nginx -t` and reload.
5. Set `DEMO_ENABLED=true` last. The worker closes expired sessions with or without the flag.

[`ops/configure`](../ops/configure) changes these switches and refuses everything else, secrets included. It keeps a dated root-only copy of the previous file. The API reads them at start:

```sh
/opt/tomato-live/configure SURGE_ENABLED=true
/opt/tomato-live/release "$(basename "$(readlink /opt/tomato-live/current)")" restart
```

[`ops/release-web`](../ops/release-web) unpacks each build into `/var/www/tomato-live/<sha>`, checks that every file the page names is there and then switches the `current` link in one step. Older builds stay for a rollback. The page is built on the workstation, never on the server.

To go back, use the smallest step that helps:

| Problem             | Step                                                                                                                                        |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Demonstrations      | `configure DEMO_ENABLED=false`, then restart. Open sessions still expire.                                                                   |
| Limits, surge       | Set the switch to `false`, then restart.                                                                                                    |
| The page            | `release-web <previous sha> rollback`, or restore the previous Nginx site.                                                                  |
| The API             | Set `BATCHING_ENABLED=false`, restart, let active routes finish, then `release <previous sha> rollback`. Migrations `0010`–`0013` can stay. |
| Stored data is lost | Restore into a separate database and compare first. Never restore over the live one as a reaction to an application error.                  |

## Phase 13A release

Deployed on 27 December 2026 from 15:20 to 15:25 UTC, in the order above. Commands ran over the pinned SSH host key.

| Setting              | Value                                                                   |
| -------------------- | ----------------------------------------------------------------------- |
| API image and page   | `a469a4fdbd08368223593a7336a1067c370f4ed5`                              |
| Previous release     | `a0eb353181157645c44d3b9a1b31852c00b3ea33`, image kept                  |
| Migrations           | `0001`–`0013`                                                           |
| Switches             | Batching, surge, rate limits, demonstrations, hosted support all `true` |
| `TRUSTED_PROXIES`    | `172.18.0.1`                                                            |
| Demonstration limits | 20 sessions, 30 minutes, 4 orders each, 6 new sessions a minute per IP  |

`/opt/tomato-live/rollback/pre-13a` is root-only and holds what the server ran before: the database archive, the Nginx site, the settings, the Compose file, the release helper, roles, row counts and checksums. The daily backup job never removes it. The archive was restored into a disposable database first.

To take everything back, turn batching off and let active routes finish, then restore the old site and release:

```sh
cd /opt/tomato-live
./configure DEMO_ENABLED=false BATCHING_ENABLED=false
./release a469a4fdbd08368223593a7336a1067c370f4ed5 restart
install -m 644 rollback/pre-13a/nginx-site.conf /etc/nginx/sites-available/tomato-live
nginx -t && systemctl reload nginx
./release a0eb353181157645c44d3b9a1b31852c00b3ea33 rollback
```

- Production has no ADMIN account. The city view was checked with a temporary one, which was removed. Creating a lasting one is the owner's decision.
- SSH is limited by the Lightsail firewall. A changing home or phone address can lock the release client out while the site itself stays up. Adjust the source there and never open it to everyone.
- The host waits for a reboot after system updates. Plan it, because the site is down for a moment.

## Phase 13C release

Prepared on the branch `feature/phase-13c` and **not deployed**. Requires PowerShell 7.4 or newer, `TOMATO_SSH_KEY` and a reviewed commit on main with passing CI.

1. Install the reviewed `ops/release` and `ops/configure` on the host first. The old `release` lacks the grant on `ai_reservations`, and without it every hosted answer falls back to rules.
2. Run `./ops/deploy.ps1 -Revision $revision`. It takes a backup and applies migration `0014`, which only adds a table. Demonstrations still use fixed rules.
3. Run `./ops/deploy.ps1 -Revision $revision -Web`.
4. Set a spend limit in the provider console. Then enable the demonstrations and restart:

```sh
/opt/tomato-live/configure DEMO_SUPPORT_AI_ENABLED=true
/opt/tomato-live/release "$(basename "$(readlink /opt/tomato-live/current)")" restart
```

5. `GET /api/demo` must report `support_ai: true`. The API log must not contain `Invalid support AI configuration`, because one invalid limit turns hosted support off for everyone.
6. Ask one demonstration question and look for `AI_ASSISTED`.

To go back, set `DEMO_SUPPORT_AI_ENABLED=false` and restart. For the whole release run `./ops/deploy.ps1 -Revision a469a4fdbd08368223593a7336a1067c370f4ed5 -Rollback`, and again with `-Web`. Migration `0014` can stay.

### Private administrator

No administrator exists in production yet. Install [`ops/operator`](../ops/operator) as `/opt/tomato-live/operator` with mode 750, then run this on the owner's computer from the repository with the pinned Node version:

```powershell
./ops/operator.ps1 -Action Create
./ops/operator.ps1 -Action Verify
```

The password is random and is saved before the account exists, in `$HOME\.tomato-live`, encrypted by Windows for the current user. Only its Argon2id hash reaches the server. Copy it without showing it:

```powershell
(Import-Clixml "$HOME\.tomato-live\tomato-operations-owner.xml").GetNetworkCredential().Password | Set-Clipboard
```

`-Action Rotate` replaces the password, and `-Action Disable` ends the account and its open sessions. Never give these credentials to evaluators. The sample preview is for them.

## SSE and frontend

- Budget one additional session for each API process that serves tracking. Use a direct connection or a verified session-preserving proxy for `LISTEN`. Transaction and statement poolers cannot provide persistent channel subscriptions. If the ordinary `DATABASE_URL` uses a transaction pooler, set `TRACKING_DATABASE_URL` to a verified direct URL for the same database, preserving the TLS configuration above. Standalone workers open no tracking listener.
- Route `/api/orders/:id/track` to the API. Disable response buffering and compression for it. For Nginx use `proxy_buffering off` and `gzip off` in the route's location. Forward `Authorization` and `Last-Event-ID`. Set proxy read and gateway idle timeouts comfortably above the configured heartbeat, for example 60 seconds for the default 15-second heartbeat. Preserve `Cache-Control` and verify real incremental delivery from outside the proxy. Clients reconnect across replicas using the [tracking contract](TRACKING.md). Keep the 30-second container stop grace period for stream closure and ordinary in-flight responses.
- Serve the compiled React assets on the same origin where practical. Reserve API, probe, docs and SSE paths ahead of SPA fallback. Cache fingerprinted assets and revalidate the HTML entry point.
