# Project progress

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
