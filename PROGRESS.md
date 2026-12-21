# Project progress

## Phase 0 complete locally · 21 December 2026 IST

- Strict TypeScript pnpm workspace with Fastify probes, Swagger UI and OpenAPI. PostgreSQL and PostGIS run in a persistent Compose volume. Kysely migration `0001_postgis` provisions the extension.
- Local results on Node `24.24.0` and pnpm `10.34.10` include frozen install, formatting, lint, type checking, build, 26 unit tests and three real Testcontainers tests passing. `pnpm audit` reported zero known dependency vulnerabilities.
- Verified PostgreSQL `17.12` with PostGIS `3.7.0`, migration and rerun, and a non-root API image. Nine HTTP checks passed, including readiness at `200 → 503 → 200` and liveness during a database stop. API shutdown on SIGTERM returned exit code 0.
- CI repeats frozen install, formatting, lint, types, unit tests, PostGIS integration and build. See [GitHub Actions](https://github.com/kavya020805/tomato-live/actions) for hosted runs.
- Remaining assessment work includes all business features, frontend, benchmarks, deployment and genuine commits on at least four more days. Evaluator ambiguities are in the [API contract](docs/API_CONTRACT.md). The pinned PostGIS image uses `linux/amd64`.

Next phase proposal is actor identity, JWT authentication, resource ownership and evaluator provisioning. Confirm evaluator assumptions before implementing public schemas.

Entry points are [`app.ts`](apps/api/src/app.ts), [`server.ts`](apps/api/src/server.ts) and [`migrate.ts`](apps/api/src/db/migrate.ts). Start with the [README](README.md) for setup.
