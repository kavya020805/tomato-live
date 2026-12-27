# Tomato Live

**Try it:** [Simulation](https://13.200.89.70/) · [Live demo](https://13.200.89.70/demo) · [Operations](https://13.200.89.70/operations)

**API:** [Swagger](https://13.200.89.70/docs) · [OpenAPI](https://13.200.89.70/docs/json) · [Health](https://13.200.89.70/health) · [Readiness](https://13.200.89.70/ready)

The public release runs [`a469a4f`](https://github.com/kavya020805/tomato-live/commit/a469a4fdbd08368223593a7336a1067c370f4ed5) with batching, surge-aware dispatch, rate limits and demonstrations on. Use synthetic data only. Evaluator provisioning is public on this isolated instance. See [Lightsail operations](docs/DEPLOYMENT.md#lightsail-operations) for release, rollback, HTTPS and recovery.

Tomato Live is an order dispatch and live delivery tracking backend for a single city. The Fastify API provides health probes, Swagger, account login, protected identity reads, evaluator provisioning, signed payments, an authenticated order lifecycle and customer SSE tracking backed by PostgreSQL and PostGIS. See the [architecture](ARCHITECTURE.md), the [assessment requirements](docs/REQUIREMENTS.md) and the [final audit](docs/FINAL_AUDIT.md).

Support answers use the local renderer by default. For hosted tool selection, set `SUPPORT_AI_ENABLED=true` and supply `GROQ_API_KEY` in the ignored local environment or protected runtime settings. The default model is `openai/gpt-oss-120b`. Review [which data leaves the API](docs/SUPPORT.md#hosted-inference) before enabling it. CI uses offline fixtures.

Optional [two-order batching](docs/BATCHING.md) adds rider guidance and customer-specific ETA for compatible assignments. It is on in the public release. The default is off. Set `BATCHING_ENABLED=true` on the API and worker after migration. Run the isolated `pnpm batching:smoke` after building `tomato-live-api:phase8a`.

Optional [surge-aware dispatch](docs/SURGE.md) prioritises waiting orders by nearby free capacity before the worker selects the nearest eligible rider. Set `SURGE_ENABLED=true` on the API and worker to enable it locally. The ADMIN `GET /api/admin/surge` endpoint reports aggregate demand in either mode. It is on in the public release and off by default.

Optional [distributed rate limiting](docs/RATE_LIMITING.md) shares per-actor and per-address request allowances across API instances through PostgreSQL. Set `RATE_LIMIT_ENABLED=true` on every API after migration. It is on in the public release and off by default. Behind a proxy, set `TRUSTED_PROXIES` first.

## Run the G2 workload

One command runs 200 orders with 100 riders, 10 restaurants, two APIs, a worker and every bonus feature.

```powershell
corepack pnpm simulator --profile g2 --all-features --build
```

It needs the pinned Node version, `corepack pnpm install --frozen-lockfile` and Docker with Linux containers. It needs no `.env`, database or secret. It takes about 8 minutes, prints progress, checks every order against PostgreSQL and exits nonzero on any violation.

Use `--profile competition` for 300 orders over 120 seconds. The [competition results](docs/COMPETITION_RESULTS.md) list measured runs, including how many orders were delivered at 120 seconds and how long the rest took. In the current G2 run all 100 riders moved and all 200 orders were delivered. The [simulator](docs/SIMULATOR.md) uses disposable local containers and cannot target a remote server. The [web client](docs/FRONTEND.md) plays a [recorded run](docs/replay/demo.json).

## Try it in the browser

The [web client](docs/FRONTEND.md) has three views, and all of them are public at <https://13.200.89.70>.

| View       | Address       | What it shows                                                                                                |
| ---------- | ------------- | ------------------------------------------------------------------------------------------------------------ |
| Simulation | `/`           | A recorded run of 60 orders. Needs no API.                                                                   |
| Live demo  | `/demo`       | One real order through the real API and worker, played as customer, restaurant and rider. The money is mock. |
| Operations | `/operations` | Current demand by zone and delays, for your own demo. Operators sign in for the city.                        |

What each source can show:

- The **recorded simulation** is one finished run. It shows nothing current.
- The **live demo** is current state from the real backend, with synthetic people and mock money. Sessions are separate from each other and from evaluator data.
- The **evaluator endpoints** are the ordinary API in [Swagger](https://13.200.89.70/docs).
- The city view of **operations** needs an ADMIN account. The public release has none by default.
- [Benchmarks and workloads](docs/COMPETITION_RESULTS.md) ran in local containers, never on the public server.

This starts the same parts locally: Nginx, the API image, a separate worker and PostGIS. On the public server the worker runs inside the API process. It needs Docker and the pinned Node version, but no `.env` and no key.

```powershell
corepack pnpm install --frozen-lockfile
corepack pnpm web:build
corepack pnpm local:up
```

Open <http://127.0.0.1:8080>. Choose **Live demo**, then **Start live demo**. Autoplay finishes a delivery in about 80 seconds. `pnpm local:demand` adds waiting orders to the city, and `pnpm local:down` removes the stack and its data. Operators sign in as `demo-admin` with the generated `DEMO_ADMIN_PASSWORD` in the ignored `.tools/local/stack.env`.

### Only the recorded simulation

The recording shows orders, moving riders, shared deliveries, estimates and dispatch pressure.

```powershell
corepack pnpm install --frozen-lockfile
corepack pnpm web:dev
```

Open <http://127.0.0.1:5173>. The recording is synthetic and labelled as such. The other views use the API at `TOMATO_API`, by default `http://127.0.0.1:3000`.

## Local setup

Use Node.js `24.24.0` from `.node-version`, pnpm `10.34.10` from `package.json`, and Docker with Linux containers and Compose. On a machine with several Node installations, select the pinned version in your current shell. Corepack can run the pinned pnpm without installing a global shim.

For a new local setup, copy `.env.example` to `.env` from the repository root. Set a local development password in `.env` and use the same password in `DATABASE_URL`. The example uses a public placeholder. Percent-encode reserved URL characters in the connection string.

```powershell
if (!(Test-Path .env)) { Copy-Item .env.example .env }
```

Generate independent local keys in the ignored file. The PowerShell commands leave existing configured keys unchanged and also work when upgrading from Phase 2.

```powershell
node --input-type=module -e "import {readFileSync,writeFileSync} from 'node:fs'; import {randomBytes} from 'node:crypto'; const file='.env'; const old=readFileSync(file,'utf8'); const marker='JWT_SECRET=replace-with-generated-local-signing-key'; if(old.split(/\r?\n/).includes(marker)) writeFileSync(file, old.replace(marker, 'JWT_SECRET='+randomBytes(32).toString('base64url')));"
node --input-type=module -e "import {readFileSync,writeFileSync} from 'node:fs'; import {randomBytes} from 'node:crypto'; const f='.env', s=readFileSync(f,'utf8'), k='PAYMENT_WEBHOOK_SECRET=', line=k+randomBytes(32).toString('base64url'); if(!/^PAYMENT_WEBHOOK_SECRET=/m.test(s)) writeFileSync(f,s+'\n'+line+'\n'); else if(s.split(/\r?\n/).includes(k)) writeFileSync(f,s.replace(/^PAYMENT_WEBHOOK_SECRET=\r?$/m,line));"
```

Then install dependencies, start PostgreSQL, apply migrations and start the API.

```sh
corepack pnpm install --frozen-lockfile
docker compose up -d --wait db
corepack pnpm db:migrate
corepack pnpm dev
```

Compose uses `127.0.0.1:5433` for database access and persists data in the `postgres_data` named volume. The PostGIS image targets `linux/amd64`. On ARM, Docker needs amd64 emulation.

### Environment

| Variable                             | Purpose                                                                                                                    |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                       | Required PostgreSQL connection URL for the API and migration job                                                           |
| `HOST`                               | Listen address. Defaults to `127.0.0.1` locally and `0.0.0.0` in Docker                                                    |
| `PORT`                               | HTTP port. Defaults to `3000` and can be supplied by a hosting platform                                                    |
| `LOG_LEVEL`                          | Pino level. Defaults to `info`                                                                                             |
| `JWT_SECRET`                         | Required for the API. Use 32 random bytes encoded as unpadded base64url. Provision a different secret per environment.     |
| `JWT_TTL_SECONDS`                    | Access-token lifetime, from 60 to 28800 seconds. Defaults to 3600.                                                         |
| `PAYMENT_WEBHOOK_SECRET`             | Required nonblank UTF-8 string for the API and simulator. Use the provider's exact value only in its intended environment. |
| `PAYMENT_WEBHOOK_TOLERANCE_SECONDS`  | Nonnegative safe integer. Defaults to 300 seconds in either direction, inclusive.                                          |
| `PAYMENT_API_URL`                    | Simulator only. Defaults to `http://127.0.0.1:3000`.                                                                       |
| `TRACKING_DATABASE_URL`              | Optional direct PostgreSQL URL for `LISTEN`. Defaults to `DATABASE_URL`.                                                   |
| `TRACKING_HEARTBEAT_SECONDS`         | Tracking heartbeat from 5 to 60 seconds. Defaults to 15.                                                                   |
| `TRACKING_MAX_STREAMS`               | Per-process tracking limit from 1 to 2000. Defaults to 512.                                                                |
| `TRACKING_MAX_STREAMS_PER_ACTOR`     | Per-actor tracking limit per process from 1 to 20. Defaults to 4.                                                          |
| `ENABLE_EVAL_ENDPOINTS`              | Exact `true` registers unauthenticated evaluation provisioning. Defaults to `false`.                                       |
| `RATE_LIMIT_ENABLED`                 | Exact `true` enables [shared request limits](docs/RATE_LIMITING.md). Defaults to `false`.                                  |
| `RATE_LIMIT_CLEANUP_SECONDS`         | Interval for expired-row cleanup and log summaries, from 5 to 3600 seconds. Defaults to 60.                                |
| `DEMO_ENABLED`                       | Exact `true` offers [isolated demonstrations](docs/API_CONTRACT.md#demonstrations). Defaults to `false`.                   |
| `DEMO_SUPPORT_AI_ENABLED`            | Exact `true` lets demonstrations use hosted support within [limits](docs/SUPPORT.md#request-budgets). Defaults to `false`. |
| `SUPPORT_AI_DAILY_REQUESTS`          | Provider requests a UTC day for everyone. Defaults to 400.                                                                 |
| `DEMO_SESSION_SECONDS`               | Lifetime of a demonstration from 300 to 3600 seconds. Defaults to 1800.                                                    |
| `DEMO_MAX_SESSIONS`                  | Demonstrations open at once, from 1 to 100. Defaults to 20.                                                                |
| `TRUSTED_PROXIES`                    | Comma-separated proxy addresses or CIDR ranges allowed to set `X-Forwarded-For`. Defaults to none.                         |
| `POSTGRES_USER`, `POSTGRES_DB`       | Compose database initialization. Both default to `tomato_live`                                                             |
| `POSTGRES_PASSWORD`, `POSTGRES_PORT` | Compose password and published port. Password required, port defaults to `5433`                                            |

The Compose database user and password initialize a fresh volume. Changing them in `.env` after initialization also requires changing the database credentials. `docker compose stop db` stops the database and preserves its volume.

### Commands

Use `pnpm` directly when the pinned version is active, or prefix it with `corepack`.

| Command                 | Purpose                                                                                  |
| ----------------------- | ---------------------------------------------------------------------------------------- |
| `pnpm dev`              | Start the API and restart it on code changes                                             |
| `pnpm db:migrate`       | Apply pending database migrations                                                        |
| `pnpm seed:demo`        | Explicitly create four local demo accounts                                               |
| `pnpm build`            | Compile API and migration entry points into `dist`                                       |
| `pnpm start`            | Run the compiled API                                                                     |
| `pnpm lint`             | Run ESLint                                                                               |
| `pnpm format:check`     | Check Prettier formatting                                                                |
| `pnpm typecheck`        | Type-check source and tests                                                              |
| `pnpm test`             | Run the Docker-independent unit suite                                                    |
| `pnpm support:live`     | Opt in to four synthetic [Groq checks](docs/SUPPORT.md#hosted-verification) using Docker |
| `pnpm test:integration` | Run the real PostgreSQL and PostGIS Testcontainers suite                                 |
| `pnpm simulator`        | Run a seeded [workload](docs/SIMULATOR.md) in disposable local Docker containers         |
| `pnpm simulator:replay` | Export or check a [recorded replay](docs/SIMULATOR.md#frontend-replay)                   |
| `pnpm web:dev`          | Start the [web client](docs/FRONTEND.md) with the recorded simulation                    |
| `pnpm web:e2e`          | Build the web client and run the browser tests of the recorded simulation                |
| `pnpm local:up`         | Start the production layout on port 8080                                                 |
| `pnpm web:live`         | Run the browser tests of the live views against that stack                               |
| `pnpm check`            | Run format, lint, type, unit and build checks for the API and the web client             |

### Dispatch

Run `pnpm db:migrate`, then `pnpm dev` and `pnpm worker` in separate terminals. To run both in the API process set `DISPATCH_WORKER_ENABLED=true` and start only the API. Production Compose enables this by default. A paid READY transition queues matching. Send a fresh rider ping near the pickup and poll the [offers route](docs/API_CONTRACT.md#rider-offers). Accept the intended offer, then post `PICKED_UP` and `DELIVERED` as the assigned rider. Each step uses the rider’s bearer token.

Build `docker build -t tomato-live-api:smoke .` before `pnpm payment:smoke` (signed checkout through real expiry), `pnpm dispatch:bench` (isolated two-process burst) or `pnpm reuse:bench` (300 HTTP deliveries with simulated timing). See [dispatch design and measurements](docs/DISPATCH.md).

Build `docker build -t tomato-live-api:phase10 .` before `pnpm limits:smoke` or the `pnpm limits:bench` [workloads](docs/RATE_LIMITING.md#reproduce).

For the [Phase 5C reliability audit](docs/RELIABILITY.md), use the same image and run `pnpm reliability 51`, `pnpm reliability 73` and `pnpm reliability recovery` separately. These opt-in commands create fresh local Docker resources, reconcile PostgreSQL state and save aggregate evidence under ignored `.tools/` directories.

### API container

For a managed container or VPS with persistent PostgreSQL, see the [deployment runbook](docs/DEPLOYMENT.md).

To use the development database from the built image, start `db` with Compose. Set `DATABASE_URL`, `JWT_SECRET` and `PAYMENT_WEBHOOK_SECRET` in your shell through your local secret configuration. Use the database credentials from `.env` with `db:5432` as the host and port. The Docker commands forward those variables by name and join the development database network.

```sh
docker build -t tomato-live-api .
docker run --rm --network tomato-live_default --env DATABASE_URL tomato-live-api node apps/api/dist/db/migrate.js
docker run --rm --network tomato-live_default --env DATABASE_URL --env JWT_SECRET --env PAYMENT_WEBHOOK_SECRET --env PAYMENT_WEBHOOK_TOLERANCE_SECONDS -p 127.0.0.1:3000:3000 tomato-live-api
```

### Current endpoints

| Route                                         | Behavior                                                                                             |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `GET /health`                                 | `200` with `{ "status": "ok" }` as long as the process can serve requests                            |
| `GET /ready`                                  | `200` with `{ "status": "ready" }` when PostgreSQL and PostGIS respond, or `503`                     |
| `GET /docs`                                   | Swagger UI                                                                                           |
| `GET /docs/json`                              | OpenAPI JSON                                                                                         |
| `POST /api/auth/login`                        | `200` with an access token and safe actor data for a seeded account                                  |
| `GET /api/auth/me`                            | `200` with the bearer token holder's identity                                                        |
| `GET /api/actors/:id`                         | `200` for the actor or an admin, subject to resource availability                                    |
| `POST /api/eval/actors`                       | `200` with actor IDs and tokens when enabled, otherwise `404`                                        |
| `GET /api/riders/:id/offers`                  | Own pending offers before their 30-second deadline.                                                  |
| `GET /api/riders/:id/route`                   | Own active assignments and optional shared route.                                                    |
| `POST /api/riders/:id/offers/:offerId/accept` | Accept your offer before expiry or acknowledge an active assignment.                                 |
| `POST /api/riders/:id/location`               | Active rider's own GPS ping. Returns 200 or 409 for stale observations.                              |
| `POST /api/orders`                            | Customer checkout with `Idempotency-Key`. `201` for creation and `200` for an equivalent replay.     |
| `GET /api/orders/:id`                         | `200` with current state for the owning customer, owning restaurant, assigned rider or admin.        |
| `GET /api/orders/:id/track`                   | [Authenticated SSE](docs/TRACKING.md) for the owning customer with lifecycle replay, GPS and an ETA. |
| `POST /api/support/ask`                       | [Support](docs/SUPPORT.md) for the owning customer with `order_id` and `question`.                   |
| `GET /api/demo`                               | Whether this server offers demonstrations, and which features are on.                                |
| `/api/demo/*`                                 | [Isolated demonstrations](docs/API_CONTRACT.md#demonstrations) when enabled, otherwise `404`.        |
| `GET /api/admin/delays`                       | Admin-only delay review with stage, reason and scope filters and a UUID cursor.                      |
| `POST /api/payments/webhook`                  | Authenticates X-Signature over the original bytes. One settlement per event and per order.           |
| `POST /api/orders/:id/status`                 | `200` after a permitted transition. `409` for a state conflict.                                      |

The local Swagger UI is available at [localhost:3000/docs](http://localhost:3000/docs). App errors include `error.code`, `error.message` and `error.request_id`. Responses expose that same server-generated ID in `X-Request-ID`.

Order amounts use integer INR paise. New orders have payment status `PENDING`. An acceptance attempt returns `409 PAYMENT_REQUIRED` until the signed webhook confirms payment. See the [order request examples and permissions](docs/API_CONTRACT.md#implemented-order-endpoints).

### Simulate a local payment

Start the migrated API with the local key above. Set `$orderId` to an existing unpaid order UUID and use its exact total in paise. Run in a second PowerShell window from the repository root.

```powershell
corepack pnpm payment:simulate --order $orderId --amount 29800
```

The simulator generates a unique event ID. To test replay on another unpaid order, supply the same `--event evt_example_001` on both attempts. Expect HTTP 200 then 409 and a nonzero exit on rejection. Use `--url http://127.0.0.1:3001` to override the configured loopback address. The simulator refuses redirects and prints only status or fixed usage guidance. It reads the key from the environment or ignored local file. Keep deployment keys out of local shells.

Read the order as the customer and verify `PLACED` and `SUCCEEDED`. The owning restaurant can now post `ACCEPTED`, then `READY`. See the [payment contract](docs/API_CONTRACT.md#signed-payment-webhook) for cancellation and duplicate handling.

To exercise the whole flow in isolation, run `docker build -t tomato-live-api:smoke .` then `corepack pnpm payment:smoke`. This uses a temporary network, PostGIS, fresh random credentials, migrations, real HTTP and the simulator. CI repeats it without deployment secrets.

## Completion matrix

| Area                                                                   | Status                                                                                              |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Workspace, API probes, OpenAPI, PostGIS, migrations, containers and CI | Phase 0                                                                                             |
| M1 authentication, role/ownership guards and identity route validation | Phase 1. Phase 2 applies these controls to orders.                                                  |
| Evaluation actor provisioning                                          | Phase 1                                                                                             |
| M2 order state and idempotency                                         | Phase 5B. Authorized through delivery and cancellation.                                             |
| M3 geospatial rider availability                                       | Phase 4. GPS ingestion, freshness and indexed candidate search.                                     |
| M4 durable dispatch and offers                                         | Phase 5B. Reservations, rotation, acceptance and release.                                           |
| M5 authenticated SSE tracking and ETA                                  | Phase 6B. [Live ETA with heuristic bounds](docs/ETA.md).                                            |
| M6 signed payment webhooks                                             | Phase 3. Signed settlement, replay rejection and refund review.                                     |
| M7 grounded AI support                                                 | Implemented and [verified with Groq](docs/SUPPORT.md#hosted-verification).                          |
| G1 dispatch race tests and G2 simulator                                | G1 tested through delivery and slot reuse. G2 [measured](docs/COMPETITION_RESULTS.md) in Phase 11B. |
| B1 compatible route batching                                           | Phase 8B locally. [Rider guidance and customer ETA](docs/BATCHING.md).                              |
| B3 endpoint-specific rate limiting                                     | Phase 10 locally. [Shared limits](docs/RATE_LIMITING.md), off by default.                           |
| Recorded operations replay                                             | Phase 12A locally. [Web client](docs/FRONTEND.md) without a connection to the API.                  |
| Other bonuses, live operations dashboard and actor workflows           | Planned                                                                                             |

### Test logins

After applying migrations to a local database, run this in PowerShell 7. Choose four different test-only passwords of 16–128 characters. The CLI refuses production mode. Rerunning the seed creates missing accounts and preserves existing IDs, statuses and passwords. The application never runs the seed on startup.

```powershell
$demoRoles = 'CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'
try {
  foreach ($role in $demoRoles) {
    Set-Item -Path "Env:DEMO_${role}_PASSWORD" -Value (Read-Host -MaskInput "Password for demo-$($role.ToLowerInvariant())")
  }
  corepack pnpm seed:demo
} finally {
  foreach ($role in $demoRoles) {
    Remove-Item "Env:DEMO_${role}_PASSWORD" -ErrorAction SilentlyContinue
  }
}
```

With the API running, prompt for one of the demo passwords and keep the login response in a variable. Inspect the safe identity response to confirm access.

```powershell
$response = Invoke-RestMethod http://127.0.0.1:3000/api/auth/login -Method Post `
  -ContentType 'application/json' -Body (@{
    login = 'demo-customer'
    password = Read-Host -MaskInput 'Demo customer password'
  } | ConvertTo-Json -Compress)
$headers = @{ Authorization = "Bearer $($response.access_token)" }
Invoke-RestMethod http://127.0.0.1:3000/api/auth/me -Headers $headers
Remove-Variable response, headers
```

### Evaluator provisioning

Set `ENABLE_EVAL_ENDPOINTS=true` for an isolated evaluation environment and restart the API. For a container, pass `--env ENABLE_EVAL_ENDPOINTS` as well. This endpoint is unauthenticated when enabled. Keep it disabled in environments that should restrict account creation. See the [required request and response](docs/REQUIREMENTS.md#provisioning-actors) and [limits and status codes](docs/API_CONTRACT.md#evaluation-fixture-assumptions).

```powershell
$fixtures = Invoke-RestMethod http://127.0.0.1:3000/api/eval/actors -Method Post `
  -ContentType 'application/json' -Body (@{
    riders = 100; restaurants = 10; customers = 300
    near = @{ lat = 23.0225; lng = 72.5714 }
    rider_capacity = 2
  } | ConvertTo-Json -Compress)
$headers = @{ Authorization = "Bearer $($fixtures.riders[0].token)" }
Invoke-RestMethod http://127.0.0.1:3000/api/auth/me -Headers $headers
$id = $fixtures.riders[0].id
Invoke-RestMethod "http://127.0.0.1:3000/api/riders/$id/location" -Method Post `
  -Headers $headers -ContentType 'application/json' `
  -Body '{"lat":23.0225,"lng":72.5714}'
Remove-Variable fixtures, headers
```

Send a [location ping](docs/API_CONTRACT.md#rider-location) every five seconds. New riders start offline and go offline again after 60 seconds of silence. Nearby search stays internal. Run the [isolated Docker benchmark](docs/GEOSPATIAL.md) with `corepack pnpm location:bench` after building the smoke image.

See the [AI usage log](docs/AI_USAGE.md), [walkthrough notes](docs/WALKTHROUGH.md) and [phase progress](PROGRESS.md).
