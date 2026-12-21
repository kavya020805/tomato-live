# Project progress

## Phase 4 complete locally · 21 December 2026 IST

- M3 adds [authenticated rider pings](docs/API_CONTRACT.md#rider-location), atomic replacement of one geography point per rider, strict 60-second freshness and internal nearest-first search. Migration `0005_rider_locations` adds the profile foreign key, primary key and GiST. Dispatch, reservations, offers and tracking remain future work.
- Node 24.24.0 and pnpm 10.34.10 passed `pnpm check` including production build after formatting three migration assertions. **123 unit and 117 PostgreSQL/PostGIS integration tests passed**, zero skips. Fresh install, populated Phase 3 upgrade, reruns, restart, microsecond cutoff, role and ownership checks, independent API pools, blocked conflicts and geographic boundaries passed. The evaluator fixture verified all 410 tokens.
- [Real Docker HTTP and plan measurements](docs/GEOSPATIAL.md) verified all 1,200 pings over 60 seconds, the 100-rider burst, one newest point after a 100-request race, mixed reads and writes and a short 100 writes/s run. The initial broad join exceeded two seconds. Keyed lookups retained exact ranking and brought the 10,000-rider 20 km sample to 116.926 ms with unchanged timeouts. The 300 m sample took 4.246 ms. The extra freshness index did not improve timing consistently.
- Production Compose validation, image build, compiled migrations and rerun, container readiness, signed HTTP payment regression and location log checks passed. Dependency audit found no known vulnerabilities. Staged Gitleaks checks passed. The local `.env` remains ignored. [Hosted CI](https://github.com/kavya020805/tomato-live/actions/workflows/ci.yml) runs on push.

## Phase 3.5 complete locally · 21 December 2026 IST

- Added a standalone production Compose file for a VPS with a persistent private PostgreSQL volume, a loopback-only API port, health checks, bounded logs and restart policies. The [deployment runbook](docs/DEPLOYMENT.md) covers migration-first rollout, verified TLS, HTTPS, backup and rollback, and future worker, SSE and frontend hosting. No external deployment took place.
- On Node 24.24.0 and pnpm 10.34.10, `pnpm check` and `pnpm test:integration` passed with 110 unit and 77 PostgreSQL/PostGIS integration tests, zero failures or skips. Both Compose files validated. A cache-free Linux amd64 image build and the existing signed HTTP payment smoke passed.
- The isolated production Compose run verified UID 1000, runtime dependencies and native Argon2, no source mount or baked secret settings, external `PORT`, loopback API binding, no host DB port, health checks, fresh migrations and rerun, SIGTERM exit 0, safe logs, startup during a database outage, recovery and order persistence across API and database recreation. `sslmode=verify-full` with a mounted CA worked for the compiled migration runner and API. An untrusted server certificate and a hostname mismatch each returned API readiness HTTP 503.
- Docker reported 87 MB and 250 MB image content, and 380 MB and 1 GB local image disk usage for the API and PostGIS respectively. Idle memory was 44–45 MiB API and 48–49 MiB database. A 5.66-second checkout workload sampled up to 98.61 MiB and 70.05 MiB respectively. Startup probes first succeeded at 2.73 s (`/health`), 2.86 s (`/ready`) and 6.56 s (fresh PostGIS). [Measurement conditions and limits](docs/DEPLOYMENT.md#measured-resources).
- Managed database service, HTTPS host, evaluator isolation and retention, backup restore, and uptime monitoring remain release decisions. Hosted test results are available in [GitHub Actions](https://github.com/kavya020805/tomato-live/actions/workflows/ci.yml).

## Phase 3 complete · 21 December 2026 IST

- Implemented M6 at `POST /api/payments/webhook`. Migration `0004_payments` adds a success-only ledger unique by event and order. Payment locks the order, verifies the paise total and commits evidence and `SUCCEEDED` together. Late settlements retain cancellation and flag refund review. No refund is issued. [Contract and provisional evaluator defaults](docs/API_CONTRACT.md#signed-payment-webhook).
- Pinned frozen install, `pnpm check` including production build, and `pnpm test:integration` passed with **110 unit and 77 integration tests**, zero failures or skips. One earlier overlapping run timed out in liveness. Standalone and final runs passed with the original limits. Fresh database, Phase 2 upgrade with an existing order, previous upgrades and reruns passed. The evaluator fixture still verified all 410 tokens.
- Tests coordinated actual order lock waits in two independent pools. Twenty different event IDs for one order produced one winner. One ID across two orders paid only one. Forced receipt and order update failures rolled back and allowed the same ID to succeed on retry. Restart and freshly signed equivalent JSON preserved replay detection. Both cancellation orderings and the concurrent race ended `CANCELLED`, `SUCCEEDED`, with one receipt and refund review still required after retries. In the full run racing acceptance succeeded after payment. Separate prepayment acceptance returned 409.
- Compose validation, non-root production image build, container migration, rerun and `pnpm payment:smoke` passed. Real HTTP covered probes and Swagger, evaluator roles, checkout, unpaid rejection, wrong key, stale timestamp, reordered bytes, duplicated signature headers, formatted Unicode payment, customer read, acceptance, READY and replay. PostgreSQL showed one receipt and one pending handoff. The CLI paid a second order. Captured API logs excluded tested secrets, tokens, payload and signature values.
- Dependency audit found no known vulnerabilities. Redacted Gitleaks scans of staged content and outgoing implementation commits found no leaks. The local file `.env` remained ignored.

[GitHub Actions on implementation commit `f7a521c`](https://github.com/kavya020805/tomato-live/actions/runs/50765356080) passed all steps, including the production image and signed HTTP smoke test.

### Payment concurrency measurements

Full local integration run on Windows 11 x64, Intel Core i5-11400H, Docker Desktop Engine 29.6.2, PostgreSQL 17.12 and PostGIS 3.7.0, Node 24.24.0 and pnpm 10.34.10. Two warmed Fastify instances each had their own pool. The timer covered concurrent injection through response completion, excluding setup, signing and subsequent database checks. Other integration suites ran concurrently. These are local observations with no production capacity claim or CI latency threshold.

| Workload                   | Attempts | HTTP 200 | Expected 409 | Unexpected | Receipts | Final orders  | Wall ms |         p50 / p95 / p99 ms |
| -------------------------- | -------: | -------: | -----------: | ---------: | -------: | ------------- | ------: | -------------------------: |
| Identical signed event     |      100 |        1 |           99 |          0 |        1 | 1 SUCCEEDED   | 1131.77 | 677.59 / 1093.49 / 1124.87 |
| Distinct events and orders |      100 |      100 |            0 |          0 |      100 | 100 SUCCEEDED |  443.09 |   288.96 / 431.94 / 441.45 |

All paid orders stayed PLACED at version 1 in both batches.

## Phase 2 complete · 21 December 2026 IST

- Migration `0003_orders` adds order and item snapshots, customer-scoped creation keys, ordered transition history and a durable READY handoff. The three order routes enforce bearer authentication, stored ownership and the centralized lifecycle. Public payment confirmation and rider assignment verification remain future integrations.
- Frozen install, `pnpm check` including the production build, and `pnpm test:integration` passed. **96 unit and 65 integration tests passed**, with zero failures or skips. Real PostgreSQL tests covered a fresh database, live Phase 1 upgrade and migration reruns. The existing 410-actor evaluator test still verified every issued token.
- Across two independent API pools, 100 identical requests produced one creation, 99 replays, one initial event and one item row. Twelve mixed requests sharing a key produced one creation, five replays and six expected conflicts. Two customers using a common key each received a separate order. Simultaneous acceptance and READY attempts each produced one success and one conflict, with one event per step and one handoff. The cancellation and acceptance race committed one eligible outcome with consistent history. Injected creation, history and dispatch write failures rolled back the corresponding changes. Retrying after removal of each failure succeeded.
- Built the production API image. The isolated Docker run passed fresh migrations, a Phase 1 image upgrade, and reruns. **29 HTTP checks** across two API containers covered identity and evaluator endpoints, OpenAPI, order creation and replay, payment gating, ownership, READY, restart, and paid cancellation. The restart retained the READY handoff and original replay response. Both non-root containers exited successfully on SIGTERM. Test credentials, tokens and the checkout key were absent from API logs.
- Dependency audit returned zero known vulnerabilities. Redacted Gitleaks scans of staged and outgoing changes found no leaks. `.env` remained ignored.
- GitHub Actions passed on the implementation commit `dd1e73d`, including frozen install, format, lint, types, unit tests, real PostGIS integration and production build. [Phase 2 implementation workflow](https://github.com/kavya020805/tomato-live/actions/runs/50760768079).

The focused smoke run used warmed Fastify injection across two independent pools connected to PostgreSQL 17.12 and PostGIS 3.7.0. Tests ran on Windows 11 x64, Intel Core i5-11400H, Docker Desktop Engine 29.6.2 with Linux amd64 containers, Node 24.24.0 and pnpm 10.34.10. Measurements include the full batch of injected requests and exclude setup and subsequent database assertions.

| Concurrent workload | Attempted / successful | Expected conflicts / unexpected errors | Committed orders / initial events | Wall ms |       p50 / p95 / p99 ms |
| ------------------- | ---------------------: | -------------------------------------: | --------------------------------: | ------: | -----------------------: |
| One shared key      |              100 / 100 |                                  0 / 0 |                             1 / 1 |  377.24 | 291.90 / 373.58 / 376.73 |
| Distinct keys       |              100 / 100 |                                  0 / 0 |                         100 / 100 |  269.31 | 183.58 / 267.92 / 268.23 |

The [order contract](docs/API_CONTRACT.md#implemented-order-endpoints) records provisional checkout payloads, INR paise, replay behavior and cancellation permissions pending evaluator confirmation.

## Phase 1 complete · 21 December 2026 IST

- Migration `0002_identity` adds four actor roles, three role-specific profile tables and optional login credentials. Composite foreign keys reject a profile for the wrong role. Evaluation batch UUIDs record provenance. One typed Kysely client serves both probes and identity routes in each API process.
- JWT login, safe identity reads, role and ownership guards, and the explicit demo seed are operational. `POST /api/eval/actors` can be enabled for unauthenticated evaluation and uses one transaction for actors and profiles. This completes the M1 foundation. Business routes still need operation-specific role, ownership and validation policies.
- Windows 11 x64, Intel Core i5-11400H, Node 24.24.0, pnpm 10.34.10, and Docker Desktop Engine 29.6.2 with Linux amd64 containers. Frozen install, `pnpm check` including the production build, and `pnpm test:integration` passed. Final local result was 35 unit tests and 17 real PostgreSQL/PostGIS integration tests, with zero failures or skips. Tests verified fresh install, Phase 0 upgrade and rerun, rollback, concurrent requests, and pool cleanup.
- The integration fixture provisioned 100 riders, 10 restaurants and 300 customers at rider capacity 2 in **97.07 ms** through warmed Fastify injection and PostgreSQL 17.12/PostGIS 3.7.0. The response contained **135,442 bytes** of uncompressed JSON. Database counts matched all 410 actors and profiles, with zero credentials and admins. All 410 tokens were accepted by `/api/auth/me`. The timing excludes verification calls and database assertions.
- Compose validation, production API image build and fresh container migration plus rerun passed. The demo CLI created four accounts on its first run and zero on its second. An isolated Compose test passed 21 HTTP checks, including evaluator visibility, login, ownership, database outage and readiness recovery. Its 410-actor HTTP request took **70.78 ms**, including the local HTTP round trip. The response size and database counts matched the integration run. One token for each evaluator role was accepted. Both non-root API containers exited with code 0 on SIGTERM. Tested credentials and tokens were absent from captured logs.
- Dependency audit reported zero known vulnerabilities. Redacted Gitleaks scans of staged content and outgoing commits found no leaks. GitHub Actions passed on main at `90d78c1`, including the pinned frozen install, format, lint, types, unit tests, real PostGIS integration and production build. [Verified Phase 1 workflow](https://github.com/kavya020805/tomato-live/actions/runs/50756890736).
- Evaluator assumptions and open questions are in the [API contract](docs/API_CONTRACT.md#evaluation-fixture-assumptions).
- Next phase proposal is the order model and authorized lifecycle with concurrent idempotent creation. Confirm business payloads, monetary units and transition permissions before changing the official routes.

## Phase 0 complete locally · 21 December 2026 IST

- Strict TypeScript pnpm workspace with Fastify probes, Swagger UI and OpenAPI. PostgreSQL and PostGIS run in a persistent Compose volume. Kysely migration `0001_postgis` provisions the extension.
- Local results on Node `24.24.0` and pnpm `10.34.10` include frozen install, formatting, lint, type checking, build, 26 unit tests and three real Testcontainers tests passing. `pnpm audit` reported zero known dependency vulnerabilities.
- Verified PostgreSQL `17.12` with PostGIS `3.7.0`, migration and rerun, and a non-root API image. Nine HTTP checks passed, including readiness at `200 → 503 → 200` and liveness during a database stop. API shutdown on SIGTERM returned exit code 0.
- CI repeats frozen install, formatting, lint, types, unit tests, PostGIS integration and build. See [GitHub Actions](https://github.com/kavya020805/tomato-live/actions) for hosted runs.
- Remaining assessment work includes all business features, frontend, benchmarks, deployment and genuine commits on at least four more days. Evaluator ambiguities are in the [API contract](docs/API_CONTRACT.md). The pinned PostGIS image uses `linux/amd64`.

The published Phase 0 progress and AI usage log both record nine HTTP checks. The available history has no itemized run log to reconcile the separately reported count of eleven. The 21 Phase 1 container checks above are a new run.

Entry points are [`app.ts`](apps/api/src/app.ts), [`server.ts`](apps/api/src/server.ts) and [`migrate.ts`](apps/api/src/db/migrate.ts). Start with the [README](README.md) for setup.
