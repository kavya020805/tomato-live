# Tomato Live

Tomato Live is an order dispatch and live delivery tracking backend for a single city. Phase 0 provides a runnable Fastify service, a PostgreSQL and PostGIS development database, a migration runner, and automated checks. See the [architecture](ARCHITECTURE.md) and [assessment requirements](docs/REQUIREMENTS.md) for the planned product.

## Local setup

Use Node.js `24.24.0` from `.node-version`, pnpm `10.34.10` from `package.json`, and Docker with Linux containers and Compose. On a machine with several Node installations, select the pinned version in your current shell. Corepack can run the pinned pnpm without installing a global shim.

From the repository root, copy `.env.example` to `.env`. Set a local development password in `.env` and use the same password in `DATABASE_URL`. The example uses a public placeholder. Percent-encode reserved URL characters in the connection string.

```sh
cp .env.example .env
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

| Variable                             | Purpose                                                                         |
| ------------------------------------ | ------------------------------------------------------------------------------- |
| `DATABASE_URL`                       | Required PostgreSQL connection URL for the API and migration job                |
| `HOST`                               | Listen address. Defaults to `127.0.0.1` locally and `0.0.0.0` in Docker         |
| `PORT`                               | HTTP port. Defaults to `3000` and can be supplied by a hosting platform         |
| `LOG_LEVEL`                          | Pino level. Defaults to `info`                                                  |
| `POSTGRES_USER`, `POSTGRES_DB`       | Compose database initialization. Both default to `tomato_live`                  |
| `POSTGRES_PASSWORD`, `POSTGRES_PORT` | Compose password and published port. Password required, port defaults to `5433` |

The Compose database user and password initialize a fresh volume. Changing them in `.env` after initialization also requires changing the database credentials. `docker compose stop db` stops the database and preserves its volume.

### Commands

Use `pnpm` directly when the pinned version is active, or prefix it with `corepack`.

| Command                 | Purpose                                                  |
| ----------------------- | -------------------------------------------------------- |
| `pnpm dev`              | Start the API and restart it on code changes             |
| `pnpm db:migrate`       | Apply pending database migrations                        |
| `pnpm build`            | Compile API and migration entry points into `dist`       |
| `pnpm start`            | Run the compiled API                                     |
| `pnpm lint`             | Run ESLint                                               |
| `pnpm format:check`     | Check Prettier formatting                                |
| `pnpm typecheck`        | Type-check source and tests                              |
| `pnpm test`             | Run the Docker-independent unit suite                    |
| `pnpm test:integration` | Run the real PostgreSQL and PostGIS Testcontainers suite |
| `pnpm check`            | Run format, lint, type, unit and build checks            |

### API container

To use the development database from the built image, start `db` with Compose and set `DATABASE_URL` in your shell. Use the credentials from `.env` with `db:5432` as the host and port in the URL. The Docker commands below forward that environment variable and join the development database network.

```sh
docker build -t tomato-live-api .
docker run --rm --network tomato-live_default --env DATABASE_URL tomato-live-api node apps/api/dist/db/migrate.js
docker run --rm --network tomato-live_default --env DATABASE_URL -p 127.0.0.1:3000:3000 tomato-live-api
```

### Current endpoints

| Route            | Behavior                                                                         |
| ---------------- | -------------------------------------------------------------------------------- |
| `GET /health`    | `200` with `{ "status": "ok" }` as long as the process can serve requests        |
| `GET /ready`     | `200` with `{ "status": "ready" }` when PostgreSQL and PostGIS respond, or `503` |
| `GET /docs`      | Swagger UI                                                                       |
| `GET /docs/json` | OpenAPI JSON                                                                     |

The local Swagger UI is available at [localhost:3000/docs](http://localhost:3000/docs). App errors include `error.code`, `error.message` and `error.request_id`. Responses expose that same server-generated ID in `X-Request-ID`.

## Completion matrix

| Area                                                                   | Status  |
| ---------------------------------------------------------------------- | ------- |
| Workspace, API probes, OpenAPI, PostGIS, migrations, containers and CI | Phase 0 |
| M1 authentication, authorization and business validation               | Planned |
| M2 order state and idempotency                                         | Planned |
| M3 geospatial rider availability                                       | Planned |
| M4 durable dispatch and offers                                         | Planned |
| M5 authenticated SSE tracking                                          | Planned |
| M6 signed payment webhooks                                             | Planned |
| M7 grounded AI support                                                 | Planned |
| G1 dispatch race tests and G2 simulator                                | Planned |
| Bonuses, operations dashboard and actor workflows                      | Planned |

### Test logins — pending

Customer, restaurant, rider and admin test access will be documented when authentication and provisioning are available.

See the [AI usage log](docs/AI_USAGE.md), [walkthrough notes](docs/WALKTHROUGH.md) and [phase progress](PROGRESS.md).
